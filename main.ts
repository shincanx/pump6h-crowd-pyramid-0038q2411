// Pump.fun 6H paper-trading bot: crowd-pyramid momentum (see strategy.ts).
// The grader runs `node /bot/main.ts`; the SDK shim is vendored byte for byte
// from the competition kit (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
