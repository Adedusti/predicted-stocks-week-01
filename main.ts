// Northstar Equities Momentum — make.fun sandbox entrypoint.
// predicted-stocks-week-01 (program/v1, Node 22, standard library only).
//
// The live paper-trading bot runs on our own machine (node/bot.mjs) against
// api.predicted.gg. This sandbox program runs offline with env_secrets: false
// and has exactly one job: publish the bind receipt, PREDICTED.json, from the
// repository root (/bot) to the output directory (/output), so make.fun can
// resolve the bound predicted.gg agent and score its signed window directly.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const RECEIPT = 'PREDICTED.json';

function publishReceipt(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(join(BOT_DIR, RECEIPT), join(OUTPUT_DIR, RECEIPT));
}

try {
  publishReceipt();
  console.log(`published ${RECEIPT} to ${OUTPUT_DIR}`);
} catch (err) {
  console.error(
    `${RECEIPT} could not be copied from ${BOT_DIR}: ${(err as Error).message}`,
  );
  process.exit(1);
}
