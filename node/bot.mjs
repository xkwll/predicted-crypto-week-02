#!/usr/bin/env node
// Ember Tidewater — conservative crypto spot bot for predicted.gg paper
// trading, built for make.fun predicted-crypto-week-02.
//
// Scoring is annualized MPPM(gamma=10) over UTC daily splits. At gamma=10
// variance is punished far more than return is rewarded, so this bot is
// deliberately small: at most ~12% of equity deployed across BTC/ETH/SOL
// spot (no leverage, no funding, no liquidation risk), trend-filtered
// entries, hard stops, and a daily guard that flattens and stops for the
// UTC day after either a -0.35% or a +0.25% equity move. A tiny fixed
// $300 round-trip program clears the >=10 fills gate early at negligible
// variance. Every order is tagged mf1.<commit8>.<n>.
//
// Node >= 22, standard library only. Paper trading only; no real funds.
// Usage:
//   CT_API_KEY=... COMMIT8=<submitted commit first 8 hex> node node/bot.mjs
//   node node/bot.mjs --dry-run --once    one cycle, no orders placed
//   node node/bot.mjs --flatten           sell every crypto position, exit
// Env: CT_API_KEY (live), COMMIT8 (live), PREDICTED_API_URL,
//      BOT_STATE_PATH (default node/state.json, gitignored).

import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.COMMIT8 || '').toLowerCase();
const ARGS = new Set(process.argv.slice(2));
const DRY = ARGS.has('--dry-run');
const ONCE = ARGS.has('--once');
const FLATTEN = ARGS.has('--flatten');

const RACE_START = Date.parse('2026-12-28T21:54:00Z');
const RACE_END = Date.parse('2027-01-04T21:54:00Z');
const NO_NEW_AFTER = RACE_END - 4 * 3_600_000;   // stop opening 4h before end
const FLATTEN_FROM = RACE_END - 35 * 60_000;     // flatten in final 35 min

const UNIVERSE = [
  { symbol: 'BTC-USD', coinbase: 'BTC-USD', binance: 'BTCUSDT', minQty: 0.00006 },
  { symbol: 'ETH-USD', coinbase: 'ETH-USD', binance: 'ETHUSDT', minQty: 0.002 },
  { symbol: 'SOL-USD', coinbase: 'SOL-USD', binance: 'SOLUSDT', minQty: 0.05 },
];
const CYCLE_MS = 60_000;
const POSITION_FRAC = 0.04;        // ~4% of equity per symbol
const MAX_DEPLOYED_FRAC = 0.12;    // ~12% total, far under the 25% order cap
const SCALP_NOTIONAL = 300;        // USD, fill-gate round trips
const SCALP_HOLD_MS = 6 * 60_000;
const SCALP_GAP_MS = 14 * 60_000;  // between scalp entries
const FILL_TARGET = 16;            // comfortably past the >=10 gate
const STOP_LOSS = -0.008;
const TAKE_PROFIT = 0.012;
const TRAIL_ARM = 0.006;
const TRAIL_GIVEBACK = 0.0035;
const MAX_HOLD_MS = 36 * 3_600_000;
const COOLDOWN_MS = 60 * 60_000;   // per symbol after an exit
const DAY_LOSS_LIMIT = -0.0035;    // flatten + stop for the UTC day
const DAY_GAIN_LOCK = 0.0025;      // lock a good day, stop for the UTC day
const MAX_ORDERS_PER_HOUR = 8;     // self-cap, well under venue limits
const MIN_ORDER_GAP_MS = 75_000;

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.BOT_STATE_PATH || join(HERE, 'state.json');
const LOCK_PATH = STATE_PATH + '.lock';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const num = (v) => (v == null ? NaN : Number(v));
const fmtQty = (q) => {
  const s = q.toFixed(8).replace(/\.?0+$/, '');
  return s === '' || s === '-0' ? '0' : s;
};

// Single-copy lock: a second bot on the same state file exits at once.
function acquireLock() {
  try {
    const fd = openSync(LOCK_PATH, 'wx');
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    let pid = NaN;
    try { pid = Number(readFileSync(LOCK_PATH, 'utf8')); } catch { /* gone */ }
    let alive = false;
    if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    if (alive && pid !== process.pid) {
      console.error(`another bot copy (pid ${pid}) holds ${LOCK_PATH}; exiting`);
      process.exit(2);
    }
    try { unlinkSync(LOCK_PATH); } catch { /* raced */ }
    return acquireLock();
  }
  const release = () => { try { unlinkSync(LOCK_PATH); } catch { /* gone */ } };
  process.on('exit', release);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

// Every network call: hard timeout + bounded retries with backoff + jitter.
// A dead feed or a venue 5xx must never kill the loop.
async function fetchRetry(url, opts = {}, { tries = 3, timeoutMs = 12_000 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
      if ((res.status >= 500 || res.status === 429) && i < tries - 1) {
        const wait = Math.min(30_000, 1000 * 2 ** i + Math.random() * 500);
        await sleep(wait);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(1000 * 2 ** i + Math.random() * 500);
    }
  }
  throw lastErr ?? new Error(`fetch failed: ${url}`);
}

async function api(path, opts = {}) {
  const res = await fetchRetry(API + path, {
    ...opts,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return body;
}

// ------------------------------------------------------------------ state
function loadState() {
  const blank = {
    counter: 0, acceptedAt: [], lastOrderAt: 0, cooldownUntil: {},
    peaks: {}, openedAt: {}, scalp: null, scalpNextAt: 0, scalpIdx: 0,
    dayGuard: null, // {date, startEquity, stopped}
  };
  try {
    if (existsSync(STATE_PATH)) return { ...blank, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch (err) { log('state unreadable, starting fresh:', err.message); }
  return blank;
}
const state = loadState();
function saveState() {
  try {
    writeFileSync(STATE_PATH + '.tmp', JSON.stringify(state, null, 2));
    renameSync(STATE_PATH + '.tmp', STATE_PATH);
  } catch (err) { log('state save failed (continuing):', err.message); }
}

// ------------------------------------------------------------- price feed
// predicted.gg serves no quotes; bring our own. Coinbase 15m candles
// primary, Binance 15m klines fallback. Closes only.
const barCache = new Map();
async function coinbaseBars(asset) {
  const res = await fetchRetry(
    `https://api.exchange.coinbase.com/products/${asset.coinbase}/candles?granularity=900`,
    { headers: { 'User-Agent': 'ember-tidewater/1.0' } }, { tries: 2 });
  if (!res.ok) throw new Error(`coinbase ${res.status}`);
  const rows = await res.json(); // [time, low, high, open, close, volume], newest first
  const bars = rows.map((r) => ({ t: r[0] * 1000, c: r[4] }))
    .filter((b) => Number.isFinite(b.c)).sort((a, b) => a.t - b.t);
  if (bars.length < 60) throw new Error(`coinbase ${asset.symbol}: ${bars.length} bars`);
  return bars;
}
async function binanceBars(asset) {
  const res = await fetchRetry(
    `https://api.binance.com/api/v3/klines?symbol=${asset.binance}&interval=15m&limit=200`,
    {}, { tries: 2 });
  if (!res.ok) throw new Error(`binance ${res.status}`);
  const rows = await res.json();
  const bars = rows.map((r) => ({ t: r[0], c: Number(r[4]) })).filter((b) => Number.isFinite(b.c));
  if (bars.length < 60) throw new Error(`binance ${asset.symbol}: ${bars.length} bars`);
  return bars;
}
async function getBars(asset) {
  const hit = barCache.get(asset.symbol);
  if (hit && Date.now() - hit.at < 55_000) return hit.bars;
  let bars;
  try { bars = await coinbaseBars(asset); }
  catch (err) {
    log(`feed ${asset.symbol} coinbase failed (${err.message}), trying binance`);
    bars = await binanceBars(asset);
  }
  barCache.set(asset.symbol, { at: Date.now(), bars });
  return bars;
}

// --------------------------------------------------------------- signals
function ema(values, period) {
  if (values.length < period) return NaN;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
function rsi(values, period = 14) {
  if (values.length <= period) return NaN;
  let gain = 0, loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function signal(bars) {
  const closes = bars.map((b) => b.c);
  const price = closes[closes.length - 1];
  const fast = ema(closes, 12);   // 3h
  const slow = ema(closes, 48);   // 12h
  const r = rsi(closes);
  const mom6h = price / closes[closes.length - 25] - 1;
  const rets = [];
  for (let i = closes.length - 48; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol15m = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  // Long only in a calm uptrend: fast above slow, price above slow,
  // RSI mid-range (not chasing), 6h momentum positive, 15m vol < 0.6%.
  const long = price > slow && fast > slow * 1.001 && r >= 48 && r <= 68
    && mom6h > 0.002 && vol15m < 0.006;
  const trendBroken = fast < slow * 0.998;
  return { price, fast, slow, rsi: r, mom6h, vol15m, long, trendBroken };
}

// ----------------------------------------------------------------- venue
async function cryptoPositions() {
  const res = await api('/v1/positions');
  return (res.items || []).filter((p) => p.asset_class === 'crypto' && Math.abs(num(p.qty)) > 0);
}
async function cryptoFillCount() {
  let count = 0, cursor = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ limit: '100' });
    if (cursor != null) q.set('after', String(cursor));
    const res = await api(`/v1/fills?${q}`);
    for (const f of res.items || []) {
      if (f.asset_class === 'crypto' && Date.parse(f.filled_at) >= RACE_START) count++;
    }
    if (!res.has_more || res.next_cursor == null) break;
    cursor = res.next_cursor;
  }
  return count;
}
function ordersThisHour() {
  const cutoff = Date.now() - 3_600_000;
  state.acceptedAt = state.acceptedAt.filter((t) => t > cutoff);
  return state.acceptedAt.length;
}

// One tagged market order. The counter always advances (a client_order_id
// is never reused with a different body); only accepted orders consume the
// hourly self-cap. Returns the order, or null if capped/refused/dry-run.
async function placeOrder({ symbol, side, qty, why }) {
  const now = Date.now();
  if (why !== 'flatten' && ordersThisHour() >= MAX_ORDERS_PER_HOUR) {
    log(`skip ${side} ${symbol} (${why}): hourly self-cap reached`);
    return null;
  }
  if (why !== 'flatten' && now - state.lastOrderAt < MIN_ORDER_GAP_MS) return null;
  state.counter += 1;
  const tag = `mf1.${COMMIT8 || 'dryrun00'}.${state.counter}`;
  const body = {
    client_order_id: tag, symbol, asset_class: 'crypto', side,
    type: 'market', qty: fmtQty(qty), time_in_force: 'gtc',
  };
  if (DRY) {
    log(`[dry-run] would place ${side} ${symbol} qty=${body.qty} (${why}) tag=${tag}`);
    saveState();
    return { dry: true, ...body };
  }
  try {
    const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    const o = res.order || res;
    state.acceptedAt.push(Date.now());
    state.lastOrderAt = Date.now();
    saveState();
    log(`order ${side} ${symbol} qty=${body.qty} (${why}) -> ${o.id} status=${o.status} filled=${o.filled_qty}`);
    return o;
  } catch (err) {
    state.lastOrderAt = Date.now(); // back off after a refusal too
    saveState();
    log(`order refused/failed ${side} ${symbol} (${why}): ${err.message}`);
    return null;
  }
}

async function sellAll(positions, why) {
  for (const pos of positions) {
    const qty = num(pos.qty);
    if (!(qty > 0)) continue;
    const o = await placeOrder({ symbol: pos.symbol, side: 'sell', qty, why });
    if (o) {
      delete state.peaks[pos.symbol];
      delete state.openedAt[pos.symbol];
      state.cooldownUntil[pos.symbol] = Date.now() + COOLDOWN_MS;
      if (state.scalp?.symbol === pos.symbol) state.scalp = null;
      saveState();
    }
    await sleep(2_000);
  }
}

// ------------------------------------------------------------ scalp gate
// Tiny round trips on a symbol with no main position, until the fill gate
// is safely cleared. Runs while main positions are open too.
async function scalpStep(positions, fills, signals) {
  if (state.scalp) {
    if (Date.now() - state.scalp.at < SCALP_HOLD_MS) return false;
    const pos = positions.find((p) => p.symbol === state.scalp.symbol);
    if (pos) {
      log(`scalp: closing ${pos.symbol} (fills=${fills})`);
      await sellAll([pos], 'scalp-exit');
    } else log(`scalp: ${state.scalp.symbol} position gone, clearing`);
    state.scalp = null;
    state.scalpNextAt = Date.now() + SCALP_GAP_MS;
    saveState();
    return true;
  }
  if (fills >= FILL_TARGET || Date.now() < state.scalpNextAt) return false;
  const held = new Set(positions.map((p) => p.symbol));
  for (let i = 0; i < UNIVERSE.length; i++) {
    const asset = UNIVERSE[(state.scalpIdx + i) % UNIVERSE.length];
    if (held.has(asset.symbol)) continue;
    const price = signals[asset.symbol]?.price;
    if (!(price > 0)) continue;
    // Even the fill-gate scalp waits out a volatility spike: at gamma=10
    // a wild 6 minutes on $300 is still variance bought for nothing.
    if ((signals[asset.symbol]?.vol15m ?? 0) > 0.008) continue;
    const qty = Math.max(asset.minQty, SCALP_NOTIONAL / price);
    const o = await placeOrder({ symbol: asset.symbol, side: 'buy', qty, why: `scalp-entry fills=${fills}` });
    if (o) {
      state.scalp = { symbol: asset.symbol, at: Date.now() };
      state.scalpIdx = (state.scalpIdx + i + 1) % UNIVERSE.length;
    } else {
      state.scalpNextAt = Date.now() + 5 * 60_000; // refusal backoff
    }
    saveState();
    return true;
  }
  return false;
}

// ----------------------------------------------------------------- cycle
async function cycle() {
  const now = Date.now();
  const signals = {};
  for (const asset of UNIVERSE) {
    try { signals[asset.symbol] = signal(await getBars(asset)); }
    catch (err) { log(`feed ${asset.symbol} unavailable: ${err.message}`); }
  }
  for (const [sym, s] of Object.entries(signals)) {
    log(`${sym} px=${s.price} ema12=${s.fast.toFixed(2)} ema48=${s.slow.toFixed(2)} rsi=${s.rsi.toFixed(0)} mom6h=${(s.mom6h * 100).toFixed(2)}% vol15m=${(s.vol15m * 100).toFixed(2)}% long=${s.long}`);
  }
  if (!KEY) { log('no CT_API_KEY: feed/signal check only'); return; }

  const [account, positions, fills] = await Promise.all([
    api('/v1/account'), cryptoPositions(), cryptoFillCount(),
  ]);
  const equity = num(account.equity);
  const deployed = positions.reduce((s, p) => s + Math.abs(num(p.market_value) || num(p.qty) * num(p.avg_cost)), 0);
  log(`equity=$${equity.toFixed(2)} cash=$${num(account.cash).toFixed(2)} positions=${positions.length} deployed=$${deployed.toFixed(0)} cryptoFills=${fills}`);

  if (FLATTEN || now >= FLATTEN_FROM) {
    if (positions.length) { log('flattening all crypto positions'); await sellAll(positions, 'flatten'); }
    else log('flat; nothing to flatten');
    return;
  }
  if (now >= RACE_END) { log('race over'); return; }

  // Daily guard on UTC splits (the scoring unit): baseline is the first
  // equity seen each UTC day, persisted across restarts.
  const today = new Date(now).toISOString().slice(0, 10);
  if (state.dayGuard?.date !== today) {
    state.dayGuard = { date: today, startEquity: equity, stopped: false };
    saveState();
    log(`day baseline ${today} equity=$${equity.toFixed(2)}`);
  }
  const dayRet = equity / state.dayGuard.startEquity - 1;
  if (!state.dayGuard.stopped && (dayRet <= DAY_LOSS_LIMIT || dayRet >= DAY_GAIN_LOCK)) {
    log(`daily guard tripped: dayRet=${(dayRet * 100).toFixed(3)}%; flattening, no new trades today`);
    state.dayGuard.stopped = true;
    saveState();
    await sellAll(positions, 'day-guard');
    return;
  }
  if (state.dayGuard.stopped) { log('daily guard: stopped for today'); return; }

  // Exits first, one action per cycle keeps order pacing gentle.
  for (const pos of positions) {
    if (state.scalp?.symbol === pos.symbol) continue; // scalp owns its exit
    const s = signals[pos.symbol];
    const avg = num(pos.avg_cost);
    const px = s?.price || num(pos.mark_price);
    if (!(avg > 0) || !(px > 0)) continue;
    const ret = px / avg - 1;
    state.peaks[pos.symbol] = Math.max(state.peaks[pos.symbol] || ret, ret);
    const heldMs = now - (state.openedAt[pos.symbol] || now);
    let why = null;
    if (ret <= STOP_LOSS) why = 'stop-loss';
    else if (ret >= TAKE_PROFIT) why = 'take-profit';
    else if (state.peaks[pos.symbol] >= TRAIL_ARM && ret <= state.peaks[pos.symbol] - TRAIL_GIVEBACK) why = 'trailing-stop';
    else if (s?.trendBroken) why = 'trend-break';
    else if (heldMs > MAX_HOLD_MS) why = 'max-hold';
    if (why) {
      log(`exit ${pos.symbol} ret=${(ret * 100).toFixed(2)}% (${why})`);
      await sellAll([pos], why);
      return;
    }
  }
  saveState();

  // Fill gate next, then at most one main entry.
  if (await scalpStep(positions, fills, signals)) return;
  if (now >= NO_NEW_AFTER) { log('no new entries: inside final 4h'); return; }
  if (deployed >= equity * MAX_DEPLOYED_FRAC) return;
  const held = new Set(positions.map((p) => p.symbol));
  const candidates = UNIVERSE
    .filter((a) => !held.has(a.symbol) && signals[a.symbol]?.long
      && now >= (state.cooldownUntil[a.symbol] || 0))
    .sort((a, b) => signals[b.symbol].mom6h - signals[a.symbol].mom6h);
  const asset = candidates[0];
  if (!asset) { log('no entry signal'); return; }
  const notional = Math.min(equity * POSITION_FRAC, equity * MAX_DEPLOYED_FRAC - deployed);
  const qty = Math.max(asset.minQty, notional / signals[asset.symbol].price);
  const o = await placeOrder({ symbol: asset.symbol, side: 'buy', qty, why: 'main-entry' });
  if (o && !o.dry) {
    state.openedAt[asset.symbol] = Date.now();
    state.peaks[asset.symbol] = 0;
    saveState();
  }
}

async function main() {
  if (!DRY && !KEY) { console.error('CT_API_KEY is required for live trading'); process.exit(1); }
  if (!DRY && !FLATTEN && !/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error('COMMIT8 (first 8 hex of the submitted commit) is required for live orders');
    process.exit(1);
  }
  acquireLock();
  log(`Ember Tidewater start dry=${DRY} once=${ONCE} flatten=${FLATTEN} commit8=${COMMIT8 || '(dry)'}`);
  for (;;) {
    try { await cycle(); }
    catch (err) { log('cycle error (continuing):', err.message); }
    if (ONCE || FLATTEN) break;
    if (Date.now() >= RACE_END + 10 * 60_000) { log('race window over, exiting'); break; }
    await sleep(CYCLE_MS);
  }
}

main().catch((err) => { console.error('fatal:', err.message); process.exit(1); });
