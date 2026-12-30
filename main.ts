// Sandbox entrypoint for predicted-crypto-week-02 (Node 22, stdlib only).
// The grading sandbox runs offline with no environment secrets; the only
// job here is to copy the bind receipt byte-identically from the repo root
// (/bot/PREDICTED.json) to /output/PREDICTED.json. Live paper trading runs
// outside the sandbox via node/bot.mjs.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
