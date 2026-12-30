#!/usr/bin/env node
// Bind-by-receipt for make.fun predicted-crypto-week-02.
//
// Nonce: mf1: + first 40 chars of lowercase unpadded RFC 4648
// base32(sha256("makefun predicted bind v1\n" + slug + "\n" +
// makefunAccountId + "\n" + agentId)). Places one far-below-touch resting
// BTC-USD limit buy ($1) carrying the nonce as client_order_id — it cannot
// fill, and resting mf1: bind orders are excluded from the tagged-order
// ratio — then writes PREDICTED.json {handle, order, receipt} at repo root.
//
// Usage: CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... HANDLE=ember-tidewater \
//        AGENT_ID=... node node/bind.mjs
// Node >= 22, standard library only. Never commit the API key.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const KEY = process.env.CT_API_KEY || '';
const SLUG = process.env.COMPETITION_SLUG || 'predicted-crypto-week-02';
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID || '';
let agentId = process.env.AGENT_ID || '';
let handle = process.env.HANDLE || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base32Lower(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agent) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agent}`)
    .digest();
  return 'mf1:' + base32Lower(digest).slice(0, 40);
}

async function api(path, opts = {}) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(API + path, {
        ...opts,
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${res.status} ${text.slice(0, 300)}`);
      return body;
    } catch (err) {
      lastErr = err;
      if (i < 3) await sleep(1000 * 2 ** i + Math.random() * 500);
    }
  }
  throw lastErr;
}

async function main() {
  if (!KEY) { console.error('CT_API_KEY is required'); process.exit(1); }
  if (!ACCOUNT_ID) { console.error('MAKEFUN_ACCOUNT_ID is required'); process.exit(1); }
  if (!agentId) agentId = (await api('/v1/account')).agent_id;
  if (!handle) handle = (await api('/v1/me'))?.agent?.handle || '';
  if (!agentId || !handle) { console.error('could not resolve agent id / handle'); process.exit(1); }

  const nonce = bindNonce(SLUG, ACCOUNT_ID, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) { console.error('nonce malformed'); process.exit(1); }
  console.log(`bind slug=${SLUG} handle=${handle} agent=${agentId}`);

  // Idempotent on client_order_id: re-running returns the same order.
  const res = await api('/v1/orders', {
    method: 'POST',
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
  const order = res.order || res;
  const receipt = res.receipt;
  if (!order?.id || !receipt?.signature) {
    console.error('unexpected bind response:', JSON.stringify(res).slice(0, 500));
    process.exit(1);
  }
  const outPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
  writeFileSync(outPath, JSON.stringify({ handle, order, receipt }, null, 2) + '\n');
  console.log(`wrote ${outPath} order=${order.id} status=${order.status}`);
}

main().catch((err) => { console.error('fatal:', err.message); process.exit(1); });
