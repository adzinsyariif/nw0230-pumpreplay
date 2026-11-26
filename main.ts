// nw0230 pumpreplay entrypoint. The grader runs `node /bot/main.ts`; hello arrives first,
// then one batch per slot, and this file just wires the strategy to the shim's orders loop.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
