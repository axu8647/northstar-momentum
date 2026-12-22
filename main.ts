// Northstar Momentum sandbox entrypoint (Node 22, standard library only).
// The live bot trades on predicted.gg from our own machine (node/bot.mjs);
// this program only hands the grader the bind receipt, PREDICTED.json,
// copied from the repository root to the output directory.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(repoDir, 'PREDICTED.json');

// Fail loudly on a malformed bind file instead of copying garbage.
const parsed = JSON.parse(readFileSync(source, 'utf8'));
if (!parsed.handle || !parsed.order || !parsed.receipt) {
  console.error('PREDICTED.json must hold handle, order and receipt');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`bind receipt for @${parsed.handle} copied to ${outputDir}`);
