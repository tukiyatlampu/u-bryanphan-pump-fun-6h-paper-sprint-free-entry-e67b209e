// SPDX-License-Identifier: MIT
// Entrypoint for the pump.fun 6H paper sprint bot (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; vendor/makefun-bot.ts is the kit's
// official SDK shim copied byte for byte, and strategy.ts holds the
// regime-gated continuation strategy. Paper money only.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
