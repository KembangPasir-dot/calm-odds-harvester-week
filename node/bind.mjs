// Bind helper: place the far-below-touch resting BTC-USD limit that links this
// make.fun entry to the fresh predicted.gg agent, and write PREDICTED.json
// { handle, order, receipt } at the repo root. The bind order never fills, so
// it adds no out-of-class fill. Run once, before the first commit that counts.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, AGENT_ID, AGENT_HANDLE required.
// Optional: COMPETITION_SLUG, PREDICTED_API_URL, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

// Lowercase unpadded RFC 4648 base32.
export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32(digest).slice(0, 40)}`;
}

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} required`);
  return v;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = need('CT_API_KEY');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('AGENT_ID'));
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);
  const handle = need('AGENT_HANDLE');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || new URL('../PREDICTED.json', import.meta.url).pathname);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('expected { order, receipt } in response');
  const doc = { handle, order: accepted.order, receipt: accepted.receipt };
  // Atomic publish: a half-written PREDICTED.json must never reach a commit.
  const tmp = `${outPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 1)}\n`);
  renameSync(tmp, outPath);
  console.log(`bound ${handle} nonce=${nonce} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
