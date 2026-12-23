// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce
//   "mf1:" + first 40 chars of lowercase unpadded base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId))
// and places one far-below-touch resting limit buy on BTC-USD (qty 0.0001,
// limit $1, gtc) carrying that nonce as client_order_id. BTC-USD trades 24/7,
// so binding works outside NYSE hours, and at $1 the order never fills, so
// out_of_class_fills stays 0 for this stock race. The accepted order and its
// signed receipt are written to PREDICTED.json at the repository root.
//
// Required environment (never commit keys):
//   CT_API_KEY              API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID      make.fun account id of the entrant
//   PREDICTED_AGENT_ID      fresh predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  fresh predicted.gg agent handle
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim()
    || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'Mozilla/5.0 (northstar-equities-momentum)',
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`wrote bind receipt for @${handle} order=${accepted.receipt.order_id} to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
