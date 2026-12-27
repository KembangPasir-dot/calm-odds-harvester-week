// Sandbox entrypoint: copy PREDICTED.json to /output/PREDICTED.json.
// Runs offline with no secrets; the live bot is node/bot.mjs.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'PREDICTED.json');
const target = '/output/PREDICTED.json';

mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);

// Verify the copy byte-for-byte so a truncated write fails loudly here,
// not at intake.
const digest = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
if (digest(source) !== digest(target)) {
  throw new Error('PREDICTED.json copy hash mismatch');
}
console.log(`copied ${source} -> ${target} (sha256 verified)`);
