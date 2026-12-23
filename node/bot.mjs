// Northstar Equities Momentum — live paper-trading bot for predicted-stocks-week-01.
//
// Runs on our own machine against https://api.predicted.gg across the five NYSE
// sessions of the race (23, 24 early close, 28, 29, 30 Dec 2026). Paper money
// only: the predicted.gg account starts with 100,000 paper USD, there is no
// deposit and no real funds anywhere in this program.
//
// Scoring is MPPM(gamma = 10) over daily splits, so variance is punished hard
// and a paid place needs MPPM > 0 plus >= 10 stock fills and >= 80% of accepted
// orders tagged mf1.<commit8>.<n>. The strategy is therefore deliberately
// boring:
//
//   * Long/flat only on SPY, QQQ, AAPL, MSFT, NVDA. No shorts, no leverage,
//     no options, no crypto (the resting BTC-USD bind order never fills).
//   * Small exposure: at most ~17% of equity invested in total even when every
//     symbol is bullish, ~6% in the largest single name (SPY). A bad week for
//     US equities dents the curve; it cannot sink it.
//   * Momentum signal: EMA(12) vs EMA(48) on 5-minute closes with a dead-band,
//     confirmed by price above the slow EMA. Bearish momentum trims or exits;
//     it never opens a short.
//   * Volatility targeting: position targets scale down when realised
//     volatility runs above an 18% annualised target (never scale up).
//   * Sliced orders: at most ~0.4% of equity per order, at most two orders per
//     cycle, so positions build and unwind gradually and tagged fills
//     accumulate steadily past the 10-fill gate.
//   * Minimum participation sleeve: if stock fills are still below the gate
//     part-way through a session, a small SPY probe position (<= 0.6% of
//     equity, sliced) is built even on a neutral signal, so a flat, bearish
//     week cannot fail the fill gate by inaction.
//   * Hard risk exits: -2% stop per position (symbol rests for the day),
//     -0.8% daily-loss flatten, -2% peak drawdown flatten + one-session pause.
//   * Calendar awareness: positions are halved into each close, flattened
//     before the 24 Dec early close (four calendar days to the next session)
//     and flattened on the final session, 30 Dec, to lock the curve in.
//
// predicted.gg serves no market quotes, so prices and 5-minute history come
// from Yahoo Finance's public chart endpoint, with Stooq's CSV quote as a
// fallback and the venue's own position marks as a last resort.
//
// Every order carries client_order_id "mf1.<commit8>.<n>" with a persistent
// counter; there is no code path that can place an untagged order.
//
// Required environment (never commit keys):
//   CT_API_KEY     API key of the bound predicted.gg agent
//   RACE_COMMIT8   first 8 hex chars of the submitted git commit SHA
// Optional:
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   POLL_SECONDS   seconds between cycles (default 120)
//   STATE_FILE     persistent state path (default ./state.json beside this file)
//   ONCE=1         run a single cycle and exit

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';

// Universe and per-symbol maximum weight (fraction of equity) at full signal.
// Broad ETFs carry most of the risk; single names are satellites.
const UNIVERSE = [
  { symbol: 'SPY', maxWeight: 0.06 },
  { symbol: 'QQQ', maxWeight: 0.04 },
  { symbol: 'AAPL', maxWeight: 0.025 },
  { symbol: 'MSFT', maxWeight: 0.025 },
  { symbol: 'NVDA', maxWeight: 0.02 },
];

const SLICE_FRAC = 0.004; // max order size, fraction of equity (~$400)
const MIN_TRADE_FRAC = 0.0015; // ignore deltas below ~$150
const REBALANCE_FRAC = 0.0025; // only trade when off target by > ~$250
const MAX_ORDERS_PER_CYCLE = 2;
const DEAD_BAND = 0.0008; // EMA spread needed to call momentum bullish/bearish
const VOL_TARGET = 0.18; // annualised; scale down above this, never up
const STOP_PCT = -0.02; // per-position stop on unrealised return
const DAILY_LOSS_PCT = -0.008; // flatten and stop buying for the day
const DRAWDOWN_PCT = -0.02; // flatten and pause buys for a session
const FILL_GATE = 10; // race minimum stock fills
const PROBE_WEIGHT = 0.006; // minimum-participation SPY sleeve

// NYSE sessions of the race, America/New_York. 24 Dec closes 13:00 ET.
const SESSIONS = {
  '2026-12-23': { closeMin: 16 * 60, flatten: false },
  '2026-12-24': { closeMin: 13 * 60, flatten: true },
  '2026-12-28': { closeMin: 16 * 60, flatten: false },
  '2026-12-29': { closeMin: 16 * 60, flatten: false },
  '2026-12-30': { closeMin: 16 * 60, flatten: true },
};
const OPEN_MIN = 9 * 60 + 30;

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'Mozilla/5.0 (northstar-equities-momentum)',
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

// --- New York clock -------------------------------------------------------

function nyNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    minute: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

function sessionState() {
  const { day, minute } = nyNow();
  const session = SESSIONS[day];
  if (!session) return { day, minute, open: false, reason: 'not a race session day' };
  if (minute < OPEN_MIN) return { day, minute, open: false, reason: 'before open' };
  if (minute >= session.closeMin) return { day, minute, open: false, reason: 'after close' };
  return {
    day,
    minute,
    open: true,
    minsToClose: session.closeMin - minute,
    flattenDay: session.flatten,
  };
}

// --- Market data (external; predicted.gg serves no quotes) ----------------

async function yahooHistory(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    '?interval=5m&range=5d&includePrePost=false';
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (c) => Number.isFinite(c) && c > 0,
  );
  const price = Number(result?.meta?.regularMarketPrice);
  return {
    price: Number.isFinite(price) && price > 0 ? price : closes.at(-1) ?? null,
    closes,
  };
}

async function stooqPrice(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`stooq HTTP ${res.status} for ${symbol}`);
  const lines = (await res.text()).trim().split('\n');
  const close = Number(lines.at(-1)?.split(',')[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error(`stooq no price for ${symbol}`);
  return close;
}

async function marketData(symbol, position) {
  try {
    const { price, closes } = await yahooHistory(symbol);
    if (price) return { price, closes };
  } catch (err) {
    log(`price feed yahoo failed for ${symbol}: ${err.message}`);
  }
  try {
    return { price: await stooqPrice(symbol), closes: [] };
  } catch (err) {
    log(`price feed stooq failed for ${symbol}: ${err.message}`);
  }
  if (position?.markPrice > 0) return { price: position.markPrice, closes: [] };
  return { price: null, closes: [] };
}

// --- Signal ---------------------------------------------------------------

function ema(values, period) {
  if (values.length === 0) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

function realisedVol(closes) {
  // Annualised from 5-minute log returns (78 bars/day, 252 days/year).
  const rets = [];
  for (let i = Math.max(1, closes.length - 78); i < closes.length; i += 1) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 12) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance * 78 * 252);
}

/**
 * Momentum strength in [0, 1]: 0 = flat/bearish, 1 = full target weight.
 * Bullish needs the fast EMA above the slow EMA by more than the dead-band
 * and price above the slow EMA; strength ramps with the EMA spread.
 */
function signalStrength(price, closes) {
  if (closes.length < 48) return { strength: 0, spread: 0, vol: null };
  const fast = ema(closes.slice(-96), 12);
  const slow = ema(closes.slice(-192), 48);
  const spread = (fast - slow) / slow;
  const vol = realisedVol(closes);
  if (spread <= DEAD_BAND || price <= slow) return { strength: 0, spread, vol };
  const ramp = Math.min(1, 0.35 + (spread - DEAD_BAND) / 0.004);
  const volScale = vol && vol > VOL_TARGET ? Math.max(0.35, VOL_TARGET / vol) : 1;
  return { strength: ramp * volScale, spread, vol };
}

// --- Persistent state -----------------------------------------------------

function loadState(path) {
  const fallback = {
    seq: 0,
    peakEquity: 0,
    day: null,
    dayStartEquity: null,
    haltedDay: null,
    pauseUntilDay: null,
    cooldown: {}, // symbol -> day it rests until (inclusive)
    fillsSeen: 0,
  };
  if (!existsSync(path)) return fallback;
  try {
    return { ...fallback, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return fallback;
  }
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// --- Orders ---------------------------------------------------------------

async function placeOrder(ctx, { symbol, side, notional, qty, reason }) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  saveState(ctx.statePath, ctx.state); // burn the number before sending: never reuse
  const orderRequest = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    time_in_force: TIME_IN_FORCE,
    ...(side === 'buy' ? { notional: notional.toFixed(2) } : { qty: qty.toFixed(6) }),
  };
  try {
    const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(orderRequest),
    });
    const size = side === 'buy' ? `$${orderRequest.notional}` : `${orderRequest.qty} sh`;
    log(
      `order ${side} ${size} ${symbol} id=${clientOrderId} ` +
        `status=${accepted.order?.status ?? 'accepted'} (${reason})`,
    );
    return true;
  } catch (err) {
    log(`order rejected ${side} ${symbol} id=${clientOrderId}: ${err.message} (${reason})`);
    return false;
  }
}

// --- One strategy cycle ---------------------------------------------------

async function step(ctx) {
  const sess = sessionState();
  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');

  const state = ctx.state;
  if (state.day !== sess.day) {
    state.day = sess.day;
    state.dayStartEquity = equity;
    log(`new session day ${sess.day}, start equity ${equity.toFixed(2)}`);
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  saveState(ctx.statePath, state);

  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        avgEntry: p.avg_entry_price != null ? Number(p.avg_entry_price)
          : p.average_entry_price != null ? Number(p.average_entry_price) : null,
        unrealisedPct: p.unrealized_plpc != null ? Number(p.unrealized_plpc) : null,
      },
    ]),
  );
  const held = [...positions.entries()]
    .filter(([, p]) => Math.abs(p.qty) > 1e-9)
    .map(([s, p]) => `${s}:${p.qty}`)
    .join(' ') || 'flat';
  log(
    `equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} ` +
      `day=${sess.day} ny_min=${sess.minute} session=${sess.open ? `open(${sess.minsToClose}m to close)` : sess.reason} ` +
      `positions=${held} seq=${state.seq}`,
  );
  if (!sess.open) return;

  // Fill count for the participation gate (best effort; never blocks trading).
  let stockFills = state.fillsSeen;
  try {
    const fills = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/fills?limit=200');
    const items = fills.items ?? fills.fills ?? [];
    stockFills = items.filter((f) => (f.asset_class ?? 'stock') === 'stock').length;
    state.fillsSeen = stockFills;
    saveState(ctx.statePath, state);
  } catch (err) {
    log(`fills read failed: ${err.message}`);
  }

  const dayReturn = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  const drawdown = state.peakEquity ? equity / state.peakEquity - 1 : 0;
  let buysHalted = state.haltedDay === sess.day || (state.pauseUntilDay && sess.day <= state.pauseUntilDay);
  let flattenAll = false;

  if (dayReturn <= DAILY_LOSS_PCT && state.haltedDay !== sess.day) {
    state.haltedDay = sess.day;
    buysHalted = true;
    flattenAll = true;
    log(`daily loss ${(dayReturn * 100).toFixed(2)}% hit: flattening, no more buys today`);
  }
  if (drawdown <= DRAWDOWN_PCT) {
    const idx = Object.keys(SESSIONS).indexOf(sess.day);
    state.pauseUntilDay = Object.keys(SESSIONS)[Math.min(idx + 1, 4)] ?? sess.day;
    buysHalted = true;
    flattenAll = true;
    log(`drawdown ${(drawdown * 100).toFixed(2)}% hit: flattening, buys paused through ${state.pauseUntilDay}`);
  }
  if (sess.flattenDay && sess.minsToClose <= 20) {
    flattenAll = true;
    buysHalted = true;
    log('flatten day, last 20 minutes: closing everything');
  }
  const trimIntoClose = !flattenAll && sess.minsToClose <= 10;
  saveState(ctx.statePath, state);

  // Build the trade list: largest absolute delta first, sliced.
  const trades = [];
  for (const { symbol, maxWeight } of UNIVERSE) {
    const pos = positions.get(symbol) ?? { qty: 0, markPrice: null };
    const { price, closes } = await marketData(symbol, pos);
    if (!price) {
      log(`no price for ${symbol}; skipping`);
      continue;
    }
    const { strength, spread, vol } = signalStrength(price, closes);
    const currentValue = pos.qty * price;

    // Per-position stop: rest the symbol for the remainder of the day.
    const posReturn = pos.unrealisedPct
      ?? (pos.avgEntry > 0 ? price / pos.avgEntry - 1 : null);
    if (pos.qty > 0 && posReturn !== null && posReturn <= STOP_PCT
        && state.cooldown[symbol] !== sess.day) {
      state.cooldown[symbol] = sess.day;
      saveState(ctx.statePath, state);
      log(`stop hit on ${symbol} (${(posReturn * 100).toFixed(2)}%): exiting, resting today`);
    }

    let targetWeight = maxWeight * strength;
    if (symbol === 'SPY' && stockFills < FILL_GATE + 2 && sess.minute >= OPEN_MIN + 30
        && !buysHalted && !flattenAll) {
      // Minimum participation sleeve so the fill gate cannot fail by inaction.
      targetWeight = Math.max(targetWeight, PROBE_WEIGHT);
    }
    if (flattenAll || buysHalted || state.cooldown[symbol] === sess.day) targetWeight = 0;
    if (trimIntoClose) targetWeight *= 0.5;

    const targetValue = equity * targetWeight;
    const delta = targetValue - currentValue;
    log(
      `${symbol} price=${price.toFixed(2)} spread=${(spread * 100).toFixed(3)}% ` +
        `vol=${vol ? (vol * 100).toFixed(1) + '%' : 'n/a'} strength=${strength.toFixed(2)} ` +
        `held=$${currentValue.toFixed(0)} target=$${targetValue.toFixed(0)} fills=${stockFills}`,
    );
    if (Math.abs(delta) < equity * REBALANCE_FRAC && !flattenAll) continue;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC) continue;

    const slice = Math.min(Math.abs(delta), equity * SLICE_FRAC);
    if (delta > 0) {
      trades.push({ symbol, side: 'buy', notional: slice, delta, reason: `momentum target $${targetValue.toFixed(0)}` });
    } else {
      const sellValue = flattenAll ? currentValue : slice;
      const sellQty = Math.min(pos.qty, sellValue / price);
      if (sellQty > 0) {
        trades.push({
          symbol, side: 'sell', qty: sellQty, delta,
          reason: flattenAll ? 'flatten' : `trim to target $${targetValue.toFixed(0)}`,
        });
      }
    }
  }

  trades.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  for (const trade of trades.slice(0, MAX_ORDERS_PER_CYCLE)) {
    await placeOrder(ctx, trade);
  }
  if (trades.length === 0) log('no trades this cycle');
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim()
    || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const pollSec = Math.max(30, Number(process.env.POLL_SECONDS ?? '120'));
  const here = dirname(fileURLToPath(import.meta.url));
  const statePath = resolve(process.env.STATE_FILE?.trim() || join(here, 'state.json'));
  const ctx = { baseUrl, apiKey, commit8, statePath, state: loadState(statePath) };
  log(
    `Northstar Equities Momentum starting: symbols=${UNIVERSE.map((u) => u.symbol).join(',')} ` +
      `commit8=${commit8} poll=${pollSec}s state=${statePath} seq=${ctx.state.seq}`,
  );
  while (true) {
    try {
      await step(ctx);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
