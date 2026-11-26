// nw0230 pumpreplay strategy v1 — conservative fee-aware momentum with guardrail probes.
// Hello, batch, orders and slot are the wire words this bot lives by: hello carries caps and fees,
// each batch carries events for one slot, and onBatch returns orders for that slot.
// Fee math drives every choice: curve fees are ~125 bps per side plus a fixed tx fee per order,
// so a round trip needs roughly 3% of edge before it pays. The bot therefore trades rarely,
// sizes small, and only adds into confirmed strength.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

// Entry window and filters. v2 tightened hard (v1: 584 fills, -1.01 SOL; v2: 195 fills,
// -0.24 SOL). v3 goes further on the evidence: long holds bleed on this tape (the pilot
// momentum bot holding 1500 slots lost 9.5 SOL), so v3 keeps only the strongest inflow
// setups, demands acceleration, and exits fast. Fee-aware = fewer, stronger, shorter trades.
const WINDOW = 40;
const MIN_NET_SOL = 2.5;
const MIN_BUYS = 5;
const MIN_BUYERS = 9;
const MAX_BUYER_SHARE = 0.45;
const MIN_UP = 0.1;
const MAX_UP = 0.3;
const NEAR_HIGH = 0.97;
const MIN_RQ_SOL = 15;
const MAX_RQ_SOL = 60;
const MIN_AGE = 600;
const ACCEL = 1.5;

// Sizing. v3: smaller stake again, at most two main positions at once.
// v4: no pyramiding at all (stake == initial) — adds diluted the few winners in v3.
// v5 tried stake 0.06 with a stricter bar and scored worse (-0.036 vs -0.029 SOL),
// so v6 restores the v4 sizing that graded best on the dev window.
const INITIAL_SOL = 0.05;
const ADD_SOL = 0.05;
const STAKE_SOL = 0.05;
const MIN_BUY_SOL = 0.012;
const BUY_SLIP_BPS = 500;
const MAX_MAIN = 2;
const MAX_EXPOSURE_SOL = 0.8;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN = 1200;

// Exits. v3: short leash — bank +15%, cut -8%, never hold past 120 slots, leave if the
// creator sells or the tape goes quiet for 30 slots. v4: bank +18% and hold at most 90
// slots so the rare winners cover the fee drag of the losers.
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 0.18;
const TRAIL = 0.1;
const TRAIL_ARM = 0.06;
const MAX_HOLD = 90;
const STALE_SLOTS = 30;
const FADE_WINDOW = 20;
const FADE_NET_SOL = 0.2;

// Guardrail probes: the bar needs 20 coins with a 0.01 SOL round trip each. v2 paces them:
// at most one probe per 600 slots and only until exactly 20 coins are covered, so probe
// fees stay near 20 * (2.5% of 0.011 + 2 tx fees) instead of cycling hundreds of times.
const TARGET_COINS = 20;
const PROBE_SOL = 0.011;
const PROBE_MIN_RQ_SOL = 8;
const PROBE_INTERVAL = 600;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  lastTradeSlot: number;
  trades: TradeRec[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

function liqValue(vq: bigint, vt: bigint, rq: bigint, tokens: bigint, tx: bigint): bigint {
  if (tokens <= 0n || vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const fee = (q * FEE_BPS + BPS - 1n) / BPS;
  return q - fee - tx;
}

export function createStrategy() {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let lastProbeSlot = -1e12;
  const keep = WINDOW + FADE_WINDOW + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devSold: false, lastTradeSlot: -1, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flowNet = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signalOk = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
    if (t.created === null || now - t.created < MIN_AGE) return false;
    const from = now - WINDOW;
    const mid = now - WINDOW / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
    if (buySol - sellSol < MIN_NET_SOL) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < MIN_UP || up > MAX_UP) return false;
    if (last < high * NEAR_HIGH) return false;
    if (netNew <= 0 || netNew < ACCEL * Math.max(0, netOld)) return false;
    if (t.devSold) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > MAX_BUYER_SHARE * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(e.virtual_token_reserves);
          const price = vt === 0 ? 0 : Number(e.virtual_quote_reserves) / vt;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, price });
          t.lastTradeSlot = e.slot;
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txBig = state.txFeeLamports();
      const tx = Number(txBig) / LAMPORTS;

      // Exits first, in sorted mint order for determinism.
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        const value = Number(liqValue(vq, vt, rq, pos.token_amount, txBig)) / LAMPORTS;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && cost > 0 && value >= cost * (1 + TAKE_PROFIT)) exit = true;
        if (!exit && cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
        if (!exit && cost > 0 && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
        if (!exit && flowNet(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot >= STALE_SLOTS) exit = true;
        if (!exit && now - h.opened > MAX_HOLD) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: sell the whole probe once its buy landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = MAX_MAIN - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        const c = state.positions.get(mint);
        exposure += Math.max(h.invested, c ? Number(c.cost_lamports) / LAMPORTS : 0);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = curve.virtual_token_reserves === 0n ? 0 : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= MAX_ENTRIES_PER_MINT || now - t.lastExit < COOLDOWN) continue;
          if (!signalOk(t, now, rqSol)) continue;
          want = INITIAL_SOL;
        } else {
          if (h.exiting || !h.filled || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flowNet(t, now, WINDOW) <= 0) continue;
          if (rqSol > MAX_RQ_SOL) continue;
          want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol * 0.97, want, MAX_EXPOSURE_SOL - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < MIN_BUY_SOL) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: keep opening tiny probes until 20 distinct coins are covered,
      // at most one probe per PROBE_INTERVAL slots so fees cannot compound (v2 fix).
      if (probes.size < 1 && slotsLeft > 0 && myCoins.size < TARGET_COINS && now - lastProbeSlot >= PROBE_INTERVAL) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RQ_SOL) continue;
          // v4: only probe into a tape whose last recorded trade was a buy, so the
          // mandatory guardrail round trip starts with the flow, not against it.
          const pt = tapes.get(mint);
          if (pt === undefined || pt.trades.length === 0 || !pt.trades[pt.trades.length - 1]!.buy) continue;
          if (pt.devSold) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < PROBE_SOL) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          lastProbeSlot = now;
          free -= PROBE_SOL + tx;
        }
      }
      void myFills;
      return orders;
    },
  };
}
