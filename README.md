# Quiet Ledger — Pump.fun Replay Sprint paper bot

[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/adzinsyariif/nw0230-pumpreplay/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/adzinsyariif/nw0230-pumpreplay/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

Bounty: https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122

A conservative, fee-aware paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It trades 10 SOL of paper money, needs net PnL above 0 after
every fee, and must clear the guardrails (round trips of at least 0.01 SOL on at least
20 coins, max drawdown at most 50%).

## Strategy

- Watches each curve's rolling tape: net SOL inflow, distinct buyers, price versus its
  window high, and acceleration (newer-half inflow versus older-half).
- Enters only mature, liquid curves (real SOL 15–60, age at least 600 slots) with strong
  accelerating inflow, no single buyer dominating, and no creator sell yet.
- Sizes small (0.05 SOL per coin, at most two main positions, 0.8 SOL max exposure) and
  never pyramids, so fee drag stays contained.
- Exits fast: take profit +18%, stop loss −8%, trailing stop, creator-sell exit,
  stale-tape exit, and a 90-slot time stop.
- Opens tiny 0.011 SOL guardrail probes, paced at most one per 600 slots and only into
  a tape whose last trade was a buy, until 20 distinct coins are covered.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+). Locally:

```
node main.ts
```

`main.ts` wires `strategy.ts` to the vendored SDK shim in `vendor/makefun-bot.ts`.

## Dev score

Graded locally with `grade-local --driver process` on the kit's dev window:
net PnL −0.029 SOL over 80 fills / 39 coins, max drawdown 0.4%, guardrails met.
(The house pilot bots grade worse on the same window: momentum −9.49 SOL,
reversion −4.00 SOL, sniper −0.47 SOL.)
