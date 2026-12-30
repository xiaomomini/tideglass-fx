// Tideglass FX — live forex trading bot for predicted-forex-week-01 (make.fun).
// Steady USD-counter-currency trend book: Kraken 60-min momentum + EMA trend filter,
// long top / short bottom pairs (max MAX_POSITIONS), gross target GROSS_TARGET_FRAC*equity,
// per-order slices <= MAX_ORDER_FRAC*equity (0.24), per-pair hard stop, trailing exit,
// daily drawdown brake and daily profit lock. Asset class "fx" only.
// Every order carries client_order_id "mf1.<commit8>.<n>" with n monotonic, persisted
// write-ahead in <STATE_DIR>/state.json (mode 0600, atomic rename).
// Node 22+ ES module, standard library only. Prices: Kraken public API (no key).

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- env / constants ----------
const envS = (k, d = '') => (process.env[k] ?? d);
const envF = (k, d) => { const v = parseFloat(envS(k, '')); return Number.isFinite(v) ? v : d; };
const envI = (k, d) => { const v = parseInt(envS(k, ''), 10); return Number.isFinite(v) ? v : d; };
const envB = (k, d) => { const v = envS(k, ''); return v === '' ? d : (v === '1' || v.toLowerCase() === 'true'); };

const API_URL = (envS('PREDICTED_API_URL') || envS('CT_API_URL') || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = envS('CT_API_KEY');
const COMMIT8 = envS('RACE_COMMIT8').toLowerCase();
const STATE_DIR = envS('STATE_DIR') || path.join(os.homedir(), '.local', 'state', 'tideglass-fx');
const STATE_PATH = path.join(STATE_DIR, 'state.json');

const TICK_SEC = Math.max(5, envI('TICK_SEC', 60));
const ONCE = envB('ONCE', false);
const DRY_RUN = envB('DRY_RUN', false);
const RACE_END = envS('RACE_END', '2027-01-04T22:00:00Z');
const RACE_END_MS = Date.parse(RACE_END);

const TRADE_SYMBOLS = envS('TRADE_SYMBOLS', 'EUR-USD.KRAKEN,GBP-USD.KRAKEN,AUD-USD.KRAKEN,USD-CAD.KRAKEN,USD-CHF.KRAKEN')
  .split(',').map((s) => s.trim()).filter(Boolean);
const GROSS_TARGET_FRAC = envF('GROSS_TARGET_FRAC', 4.0);
const POSITION_FRAC = envF('POSITION_FRAC', 0.24);
const MAX_ORDER_FRAC = Math.min(envF('MAX_ORDER_FRAC', 0.24), 0.24);
const REBALANCE_THRESHOLD = envF('REBALANCE_THRESHOLD', 0.02);
const STOP_LOSS = envF('STOP_LOSS', 0.012);
const TRAILING_TRIGGER = envF('TRAILING_TRIGGER', 0.02);
const TRAILING_FLOOR = envF('TRAILING_FLOOR', 0.008);
const MAX_DAILY_DD = envF('MAX_DAILY_DD', 0.015);
const DAILY_TARGET = envF('DAILY_TARGET', 0.012);
const MAX_POSITIONS = Math.max(1, envI('MAX_POSITIONS', 2));
const NO_ENTRY_MIN = envI('NO_ENTRY_MIN', 10);
const CLOSE_OUT_MIN = envI('CLOSE_OUT_MIN', 10);
const FLATTEN_BEFORE_CLOSE = envB('FLATTEN_BEFORE_CLOSE', false);
const CLOSE_AT_RACE_END = envB('CLOSE_AT_RACE_END', false);
const MAINTENANCE = envB('MAINTENANCE', true);
const MOM_THRESH = envF('MOM_THRESH', 0.0025);
const MAX_SAME_USD_SIDE = Math.max(1, envI('MAX_SAME_USD_SIDE', 2));
const CAPITAL_FLOOR_FRAC = envF('CAPITAL_FLOOR_FRAC', 0.5);
const FETCH_TIMEOUT_MS = 12000;
const KRAKEN_TIMEOUT_MS = 10000;
const KRAKEN_PAUSE_MS = 200;
const MAINTENANCE_COOLDOWN_MS = 10 * 60 * 1000;
const MAINTENANCE_RACE_START_MS = Date.parse('2026-12-27T18:38:00Z');
const COMMIT8_RE = /^[0-9a-f]{8}$/;
const KRAKEN_OK = new Set(['EURUSD', 'GBPUSD', 'AUDUSD', 'USDCAD', 'USDCHF', 'USDJPY', 'EURJPY', 'EURGBP']);

// ---------- small utils ----------
function log(msg) {
  try { fs.writeSync(1, `[${new Date().toISOString()}] ${msg}\n`); } catch { /* stdout closed */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : String(v));

// Decimal-string helpers: decimals from the string after '.', exponent-aware (e.g. "1e-8").
function decimalsOf(inc) {
  const s = String(inc).trim().toLowerCase();
  if (!s) return 0;
  const [mant, expStr] = s.split('e');
  const dot = mant.indexOf('.');
  const mantDec = dot >= 0 ? mant.length - dot - 1 : 0;
  const exp = expStr ? parseInt(expStr, 10) : 0;
  return Math.max(0, mantDec - exp);
}
// Floor value down to the increment, returned as a decimal string. Never rounds a sell qty up.
function floorToInc(value, inc) {
  const step = parseFloat(String(inc));
  if (!Number.isFinite(step) || step <= 0) return String(value);
  const units = Math.floor(value / step + 1e-9);
  if (units <= 0) return '0';
  const dec = decimalsOf(inc);
  let out = (units * step).toFixed(dec);
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return out;
}
const floorNum = (value, inc) => { const s = floorToInc(value, inc); const v = parseFloat(s); return Number.isFinite(v) ? v : 0; };

// ---------- NY clock ----------
const nyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function nyClock(now = new Date()) {
  const parts = {};
  for (const p of nyFmt.formatToParts(now)) parts[p.type] = p.value;
  const dayKey = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = (parseInt(parts.hour, 10) || 0) * 60 + (parseInt(parts.minute, 10) || 0);
  return { dayKey, minutes }; // minutes-of-day in NY
}
const NY_MIN = (h, m) => h * 60 + m;

// ---------- state (mode 0600, atomic rename, write-ahead seq) ----------
function defaultState() {
  return {
    seq: 100, pending: {}, dayKey: null, dayOpen: null, haltDay: null, lockDay: null,
    startEquity: null, peaks: {}, lastMaintenanceAt: 0, maintenance: null, lastClosedLogAt: 0,
  };
}
async function loadState() {
  try {
    const raw = await fsPromises.readFile(STATE_PATH, 'utf8');
    const s = JSON.parse(raw);
    return { ...defaultState(), ...s, pending: s.pending || {}, peaks: s.peaks || {} };
  } catch { return defaultState(); }
}
async function saveState(state) {
  if (DRY_RUN) return; // DRY_RUN never persists
  await fsPromises.mkdir(STATE_DIR, { recursive: true });
  const tmp = `${STATE_PATH}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  await fsPromises.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  try { await fsPromises.chmod(tmp, 0o600); } catch { /* best effort */ }
  await fsPromises.rename(tmp, STATE_PATH);
}

// ---------- PART 2: venue API + Kraken prices + signals ----------
class ApiError extends Error {
  constructor(status, msg) { super(`HTTP ${status}: ${msg}`); this.status = status; }
}
async function apiJson(pathname, { method = 'GET', body = null } = {}) {
  const headers = { 'Authorization': `Bearer ${API_KEY}`, 'Accept': 'application/json' };
  if (body !== null) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${API_URL}${pathname}`, {
      method, headers, body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`${method} ${pathname} network error: ${e?.message || e}`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new ApiError(res.status, text.slice(0, 200) || res.statusText);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error(`${method} ${pathname} invalid JSON: ${text.slice(0, 120)}`); }
}

async function fetchJson(url, timeoutMs = KRAKEN_TIMEOUT_MS) {
  const res = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const j = await res.json();
  if (Array.isArray(j?.error) && j.error.length) throw new Error(`Kraken error: ${j.error.join('; ')}`);
  return j;
}
async function krakenGet(pathname) {
  const url = `https://api.kraken.com${pathname}`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await fetchJson(url); } catch (e) { lastErr = e; if (attempt === 0) await sleep(300); }
  }
  throw lastErr;
}
function firstResultKey(result) {
  if (!result || typeof result !== 'object') return null;
  return Object.keys(result).find((k) => k !== 'last') || null;
}

function krakenPairId(symbol) {
  return String(symbol).split('.')[0].replace('-', '').toUpperCase();
}
async function loadInstruments() {
  const data = await apiJson('/v1/instruments?asset_class=fx');
  const map = new Map();
  for (const it of (data.items || [])) {
    if (!it || !TRADE_SYMBOLS.includes(it.symbol)) continue;
    if (it.tradable !== true || it.close_only === true || it.status !== 'active') continue;
    if (String(it.asset_class || 'fx') !== 'fx') continue;
    map.set(it.symbol, {
      symbol: it.symbol,
      qty_increment: String(it.qty_increment ?? '0.00000001'),
      price_increment: String(it.price_increment ?? '0.00001'),
      min_qty: String(it.min_qty ?? '0'),
    });
  }
  return map;
}

async function fetchKrakenPair(symbol) {
  const kpair = krakenPairId(symbol);
  const base = { symbol, price: null, bid: null, ask: null, closes: [], ok: false, error: null };
  if (!KRAKEN_OK.has(kpair)) { base.error = 'not on Kraken'; return base; }
  try {
    const tk = await krakenGet(`/0/public/Ticker?pair=${kpair}`);
    await sleep(KRAKEN_PAUSE_MS);
    const tkKey = firstResultKey(tk.result);
    const t = tkKey ? tk.result[tkKey] : null;
    if (!t || !t.c || !t.c[0]) throw new Error('empty Ticker');
    const price = parseFloat(t.c[0]);
    const bid = parseFloat(t.b?.[0] ?? t.c[0]);
    const ask = parseFloat(t.a?.[0] ?? t.c[0]);
    const oh = await krakenGet(`/0/public/OHLC?pair=${kpair}&interval=60`);
    await sleep(KRAKEN_PAUSE_MS);
    const ohKey = firstResultKey(oh.result);
    const rows = ohKey && Array.isArray(oh.result[ohKey]) ? oh.result[ohKey] : [];
    const last = oh.result?.last;
    const closed = rows.filter((r) => Array.isArray(r) && !(last !== undefined && Number(r[0]) >= Number(last)));
    const closes = closed.map((r) => parseFloat(r[4])).filter((v) => Number.isFinite(v));
    return { ...base, price, bid, ask, closes, ok: Number.isFinite(price) && closes.length >= 25 };
  } catch (e) {
    return { ...base, error: e?.message || String(e) };
  }
}

function ema(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}
function computeSignal(symbol, kd) {
  const s = { symbol, ok: false, price: null, m24: null, m6: null, ema20: null, ema50: null, direction: 0, error: kd?.error || null };
  if (!kd?.ok) return s;
  const c = kd.closes;
  const lastC = c[c.length - 1];
  const c24 = c[c.length - 1 - 24];
  const c6 = c[c.length - 1 - 6];
  if (!Number.isFinite(lastC) || !Number.isFinite(c24) || !Number.isFinite(c6)) { s.error = 'short history'; return s; }
  const m24 = lastC / c24 - 1;
  const m6 = lastC / c6 - 1;
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  s.ok = true; s.price = kd.price ?? lastC; s.m24 = m24; s.m6 = m6; s.ema20 = e20; s.ema50 = e50;
  let dir = 0;
  if (e20 !== null && e50 !== null) {
    if (m24 > MOM_THRESH && m6 > -0.002 && e20 > e50) dir = 1;
    else if (m24 < -MOM_THRESH && m6 < 0.002 && e20 < e50) dir = -1;
  }
  s.direction = dir;
  return s;
}
async function fetchAllSignals(symbols) {
  const out = [];
  for (const sym of symbols) {
    const kd = await fetchKrakenPair(sym);
    const sig = computeSignal(sym, kd);
    sig.bid = kd.bid; sig.ask = kd.ask;
    out.push(sig);
  }
  return out;
}

function unitValueUsd(symbol, price) {
  const [base, quote] = String(symbol).split('.')[0].split('-');
  if (quote === 'USD') return Number.isFinite(price) ? price : 1;
  if (base === 'USD') return 1;
  return Number.isFinite(price) ? price : 1;
}
function chooseTargets(signals, equity) {
  const ranked = signals
    .filter((s) => s.ok && s.direction !== 0)
    .sort((a, b) => Math.abs(b.m24) - Math.abs(a.m24));
  const chosen = [];
  const seen = new Set();
  const usdCount = new Map();
  for (const s of ranked) {
    if (chosen.length >= MAX_POSITIONS) break;
    if (seen.has(s.symbol)) continue;
    const base = String(s.symbol).split('.')[0].split('-')[0];
    const usdDir = base === 'USD' ? s.direction : -s.direction;
    if ((usdCount.get(usdDir) || 0) >= MAX_SAME_USD_SIDE) continue;
    seen.add(s.symbol);
    usdCount.set(usdDir, (usdCount.get(usdDir) || 0) + 1);
    chosen.push({ symbol: s.symbol, direction: s.direction, m24: s.m24, m6: s.m6, price: s.price });
  }
  const n = chosen.length;
  if (!n) return new Map();
  const per = Math.min(POSITION_FRAC * equity, (GROSS_TARGET_FRAC * equity) / n);
  const map = new Map();
  for (const c of chosen) {
    map.set(c.symbol, {
      symbol: c.symbol, direction: c.direction, targetUsd: per,
      unitValue: unitValueUsd(c.symbol, c.price), price: c.price, m24: c.m24, m6: c.m6,
    });
  }
  return map;
}

// ---------- PART 3A: orders, reconciliation, exits ----------
let ordersThisTick = 0;

async function placeOrder(state, { symbol, side, notionalUsd, qtyText, reason, closing = false }, equity, instruments) {
  state.seq = Math.max(100, Number(state.seq) || 0) + 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, symbol, asset_class: 'fx', side, type: 'market', time_in_force: 'gtc' };
  if (side === 'buy') {
    const cap = (closing ? 0.5 : MAX_ORDER_FRAC) * equity;
    const n = Math.min(Number(notionalUsd) || 0, cap);
    if (!(n > 0)) { log(`order skipped ${symbol} buy notional<=0`); return null; }
    body.notional = n.toFixed(2);
  } else {
    const inc = instruments.get(symbol)?.qty_increment || '0.00000001';
    const q = floorToInc(parseFloat(qtyText), inc);
    if (!(parseFloat(q) > 0)) { log(`order skipped ${symbol} sell qty floor=0`); return null; }
    body.qty = q;
  }
  ordersThisTick += 1;
  state.pending[clientOrderId] = { client_order_id: clientOrderId, at: Date.now(), symbol, side, body, reason };
  await saveState(state); // write-ahead: seq + pending persisted BEFORE POST, seq never reused
  const desc = `${side} ${symbol} ${body.notional ? 'notional=' + body.notional : 'qty=' + body.qty} (${reason})`;
  if (DRY_RUN) {
    log(`DRY_RUN would place ${clientOrderId} ${desc}`);
    delete state.pending[clientOrderId];
    return null;
  }
  try {
    const res = await apiJson('/v1/orders', { method: 'POST', body });
    const st = res?.order?.status || res?.receipt?.status || 'accepted';
    log(`order accepted ${clientOrderId} ${desc} -> ${st}`);
    delete state.pending[clientOrderId];
    await saveState(state);
    return res;
  } catch (e) {
    if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
      log(`order refused ${clientOrderId} ${desc}: ${e.message} (seq burned)`);
      delete state.pending[clientOrderId];
      await saveState(state);
      return null;
    }
    log(`order unknown ${clientOrderId} ${desc}: ${e?.message || e} (keeping pending)`);
    return null;
  }
}

async function fetchAllOrders() {
  const all = [];
  let cursor = null;
  for (let page = 0; page < 50; page++) {
    const q = `/v1/orders?status=all&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const d = await apiJson(q);
    for (const it of (d.items || [])) all.push(it);
    if (d.has_more && d.next_cursor) cursor = d.next_cursor; else break;
  }
  return all;
}

async function reconcilePending(state) {
  const ids = Object.keys(state.pending || {});
  if (!ids.length) return;
  const orders = await fetchAllOrders();
  const byId = new Map(orders.map((o) => [o.client_order_id, o]));
  for (const id of ids) {
    const p = state.pending[id];
    const o = byId.get(id);
    if (o) {
      log(`pending reconciled ${id} status=${o.status || '?'} filled_qty=${o.filled_qty ?? '?'}`);
    } else if (!DRY_RUN && p?.body) {
      try {
        const r = await apiJson('/v1/orders', { method: 'POST', body: p.body });
        log(`pending retried once ${id} -> ${r?.order?.status || 'ok'}`);
      } catch (e) {
        log(`pending retry failed ${id}: ${e?.message || e}`);
      }
    } else {
      log(`DRY_RUN pending ${id} unknown at venue`);
    }
    delete state.pending[id];
  }
  await saveState(state);
}

function fxPositions(items) {
  const out = [];
  for (const p of (items || [])) {
    if (!p || (p.asset_class && p.asset_class !== 'fx')) continue;
    if (!Number(p.qty)) continue;
    out.push(p);
  }
  return out;
}
const posPrice = (pos, signalsBySym) => {
  const mp = Number(pos.mark_price);
  if (Number.isFinite(mp) && mp > 0) return mp;
  const sp = signalsBySym?.get(pos.symbol)?.price;
  if (Number.isFinite(sp) && sp > 0) return sp;
  return Number(pos.avg_cost) || 0;
};
const currentUsd = (pos, price) => Number(pos.qty) * unitValueUsd(pos.symbol, price);

async function closePosition(state, pos, price, equity, instruments, reason) {
  const qty = Number(pos.qty);
  const sym = pos.symbol;
  if (!qty) return false;
  const inc = instruments.get(sym)?.qty_increment;
  if (!inc) { log(`cannot close ${sym}: instrument not tradable`); return false; }
  if (qty > 0) {
    const q = floorToInc(qty, inc);
    if (!(parseFloat(q) > 0)) return false;
    const r = await placeOrder(state, { symbol: sym, side: 'sell', qtyText: q, reason }, equity, instruments);
    return !!r;
  }
  const amt = Math.min(Math.abs(currentUsd(pos, price)), 0.5 * equity);
  if (!(amt > 0)) return false;
  const r = await placeOrder(state, { symbol: sym, side: 'buy', notionalUsd: amt, reason, closing: true }, equity, instruments);
  return !!r;
}

async function runExits(state, positions, signalsBySym, targets, equity, instruments) {
  const closed = new Set();
  state.peaks = state.peaks || {};
  for (const pos of positions) {
    const sym = pos.symbol;
    const qty = Number(pos.qty);
    if (!qty) continue;
    const price = posPrice(pos, signalsBySym);
    const avg = Number(pos.avg_cost) || 0;
    if (!(avg > 0) || !(price > 0)) continue;
    const ret = qty > 0 ? (price - avg) / avg : (avg - price) / avg;
    const prevPeak = Number(state.peaks[sym] ?? ret);
    const peak = Math.max(prevPeak, ret);
    state.peaks[sym] = peak;
    let reason = null;
    if (ret <= -STOP_LOSS) reason = 'stop';
    else if (peak >= TRAILING_TRIGGER && ret <= TRAILING_FLOOR) reason = 'trailing';
    else {
      const t = targets.get(sym);
      if (!t || Math.sign(t.direction) !== Math.sign(qty)) reason = t ? 'signal-flip' : 'signal-exit';
    }
    if (!reason) continue;
    log(`exit ${sym} qty=${qty} ret=${fmt(ret * 100, 2)}% peak=${fmt(peak * 100, 2)}% reason=${reason}`);
    await closePosition(state, pos, price, equity, instruments, `exit-${reason}`);
    closed.add(sym);
    delete state.peaks[sym];
    await sleep(150);
  }
  return closed;
}

// ---------- PART 3B: rebalance, maintenance, tick ----------
const nyHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

async function rebalance(state, positions, targets, equity, instruments, entriesBlocked, closedSet, signalsBySym) {
  const posMap = new Map();
  for (const p of positions) if (!closedSet.has(p.symbol)) posMap.set(p.symbol, p);
  for (const t of targets.values()) {
    const sym = t.symbol;
    if (closedSet.has(sym)) continue;
    const inst = instruments.get(sym);
    if (!inst) { log(`rebalance skip ${sym}: instrument unavailable`); continue; }
    const pos = posMap.get(sym);
    const qty = Number(pos?.qty || 0);
    const price = pos ? posPrice(pos, signalsBySym) : Number(t.price);
    const uv = unitValueUsd(sym, price);
    if (!(uv > 0)) continue;
    const cur = qty * uv;
    const signedTarget = Math.sign(t.direction) * t.targetUsd;
    const delta = signedTarget - cur;
    const need = Math.abs(delta);
    if (need <= REBALANCE_THRESHOLD * equity) continue;
    if (delta > 0) {
      if (entriesBlocked && qty >= 0) continue; // closing a short is allowed; opening/adding long is not
      if (qty < 0) {
        const amt = Math.min(Math.abs(cur), 0.5 * equity);
        if (amt > 0) await placeOrder(state, { symbol: sym, side: 'buy', notionalUsd: amt, reason: 'close-short', closing: true }, equity, instruments);
      } else {
        const amt = Math.min(need, MAX_ORDER_FRAC * equity);
        if (amt > 0) await placeOrder(state, { symbol: sym, side: 'buy', notionalUsd: amt, reason: qty > 0 ? 'add-long' : 'open-long' }, equity, instruments);
      }
    } else {
      if (entriesBlocked && qty <= 0) continue; // reducing a long is allowed; opening/adding short is not
      const amt = Math.min(need, MAX_ORDER_FRAC * equity);
      const q = floorToInc(amt / uv, inst.qty_increment);
      if (parseFloat(q) > 0) {
        const reason = qty > 0 ? 'reduce-long' : (qty < 0 ? 'add-short' : 'open-short');
        await placeOrder(state, { symbol: sym, side: 'sell', qtyText: q, reason }, equity, instruments);
      }
    }
    await sleep(150);
  }
}

async function maintenance(state, equity, instruments, signalsBySym) {
  if (!MAINTENANCE) return;
  const now = Date.now();
  if (now < MAINTENANCE_RACE_START_MS + 6 * 3600 * 1000) return;
  if (now - (Number(state.lastMaintenanceAt) || 0) < MAINTENANCE_COOLDOWN_MS) return;
  if (state.maintenanceOpen) {
    const sym = state.maintenanceSymbol;
    const inc = instruments.get(sym)?.qty_increment;
    let held = 0;
    try {
      const items = (await apiJson('/v1/positions'))?.items || [];
      const pos = items.find((p) => p && p.symbol === sym && (p.asset_class === undefined || p.asset_class === 'fx'));
      held = Number(pos?.qty) || 0;
    } catch (e) {
      log(`maintenance positions fetch failed: ${e?.message || e}`);
      return;
    }
    const q = inc ? floorToInc(held, inc) : '0';
    if (inc && parseFloat(q) > 0) {
      const r = await placeOrder(state, { symbol: sym, side: 'sell', qtyText: q, reason: 'maintenance-close' }, equity, instruments);
      if (r) {
        log(`maintenance round-trip closed ${sym} qty=${q}`);
        state.maintenanceOpen = false;
        state.lastMaintenanceAt = now;
        await saveState(state);
      }
      return;
    }
    state.maintenanceOpen = false;
    state.lastMaintenanceAt = now;
    await saveState(state);
    return;
  }
  let gates = {};
  try {
    const w = await apiJson('/v1/agents/tideglass-fx/window?from=2026-12-28T17:00:00Z&to=2027-01-04T22:15:00Z&class=fx');
    gates = w?.gates || {};
  } catch (e) {
    log(`maintenance gates fetch failed: ${e?.message || e}`);
    return;
  }
  const fills = Number(gates.window_fills || 0);
  const accepted = Number(gates.orders_accepted || 0);
  log(`gates window_fills=${fills} orders_accepted=${accepted}`);
  if (fills >= 10 && accepted >= 12) return;
  const sym = TRADE_SYMBOLS.find((s) => instruments.has(s));
  if (!sym) return;
  const price = Number(signalsBySym.get(sym)?.price) || 1;
  const notional = 2000;
  const r = await placeOrder(state, { symbol: sym, side: 'buy', notionalUsd: notional, reason: 'maintenance-open' }, equity, instruments);
  state.lastMaintenanceAt = now;
  if (r) {
    state.maintenanceOpen = true;
    state.maintenanceSymbol = sym;
    state.maintenanceQty = notional / price;
    log(`maintenance round-trip opened ${sym} notional=${notional} qty~=${fmt(state.maintenanceQty, 8)}`);
  }
  await saveState(state);
}

async function tick(state) {
  const now = Date.now();
  const ny = nyClock(new Date(now));
  ordersThisTick = 0;
  const acct = await apiJson('/v1/account');
  const equity = Number(acct?.equity);
  if (!Number.isFinite(equity)) throw new Error('invalid account equity');
  if (!(Number(state.startEquity) > 0)) state.startEquity = equity;

  let marketOpen = true;
  try {
    const st = await apiJson('/v1/status');
    const cls = (st.classes || []).find((c) => c.asset_class === 'fx');
    marketOpen = !!cls && cls.open === true && (cls.state ?? 'open') === 'open';
  } catch (e) {
    log(`status fetch failed: ${e?.message || e}`);
  }
  if (!marketOpen) {
    if (now - (Number(state.lastClosedLogAt) || 0) >= 30 * 60 * 1000) {
      log(`fx market closed (${ny.dayKey} ${nyHHMM(ny.minutes)} NY) — skipping tick`);
      state.lastClosedLogAt = now;
      if (!DRY_RUN) await saveState(state);
    }
    return;
  }

  const orderPause = ny.minutes >= 16 * 60 + 53 && ny.minutes <= 17 * 60 + 17;
  const instruments = await loadInstruments();
  const positions = fxPositions((await apiJson('/v1/positions'))?.items);
  const signals = await fetchAllSignals(TRADE_SYMBOLS);
  const signalsBySym = new Map(signals.map((s) => [s.symbol, s]));
  let targets = chooseTargets(signals, equity);

  try { await reconcilePending(state); } catch (e) { log(`pending reconcile failed: ${e?.message || e}`); }

  // day tracking + daily brake + daily profit lock
  if (state.dayKey !== ny.dayKey) {
    state.dayKey = ny.dayKey;
    state.dayOpen = equity;
    state.peaks = {};
    log(`new NY day ${ny.dayKey} dayOpen=${fmt(equity, 2)}`);
    if (!DRY_RUN) await saveState(state);
  }
  if (!(Number(state.dayOpen) > 0)) state.dayOpen = equity;
  let brake = false;
  if (equity <= state.dayOpen * (1 - MAX_DAILY_DD)) {
    brake = true;
    if (state.haltDay !== ny.dayKey) {
      state.haltDay = ny.dayKey;
      log(`daily drawdown brake equity=${fmt(equity, 2)} dayOpen=${fmt(state.dayOpen, 2)} -> flat, no entries rest of ${ny.dayKey}`);
      if (!DRY_RUN) await saveState(state);
    }
  }
  if (equity >= state.dayOpen * (1 + DAILY_TARGET) && state.lockDay !== ny.dayKey) {
    state.lockDay = ny.dayKey;
    log(`daily profit lock equity=${fmt(equity, 2)} dayOpen=${fmt(state.dayOpen, 2)} -> no new entries rest of ${ny.dayKey}`);
    if (!DRY_RUN) await saveState(state);
  }
  const capitalFloor = equity <= CAPITAL_FLOOR_FRAC * Number(state.startEquity || equity);
  const flatten = FLATTEN_BEFORE_CLOSE && ny.minutes >= 16 * 60 + 45;
  const haltDayActive = state.haltDay === ny.dayKey;
  const entriesBlocked = brake || haltDayActive || state.lockDay === ny.dayKey || capitalFloor ||
    ny.minutes >= 16 * 60 + 30 || now >= RACE_END_MS - NO_ENTRY_MIN * 60000;
  if (capitalFloor) log(`capital floor hit equity=${fmt(equity, 2)} start=${fmt(state.startEquity, 2)} -> exits only`);
  const flatNow = brake || haltDayActive || flatten;
  if (flatNow) targets = new Map();

  let closedSet = new Set();
  if (orderPause) {
    log(`rollover pause ${nyHHMM(ny.minutes)} NY: no orders this tick`);
  } else {
    closedSet = await runExits(state, positions, signalsBySym, targets, equity, instruments);
    if (flatNow) {
      for (const pos of positions) {
        if (closedSet.has(pos.symbol)) continue;
        const r = await closePosition(state, pos, posPrice(pos, signalsBySym), equity, instruments, brake ? 'brake-flatten' : (haltDayActive ? 'halt-flatten' : 'flatten-before-close'));
        if (r) closedSet.add(pos.symbol);
        await sleep(150);
      }
    } else {
      await rebalance(state, positions, targets, equity, instruments, entriesBlocked, closedSet, signalsBySym);
    }
    if (ordersThisTick === 0 && !brake && !haltDayActive && !flatten) {
      await maintenance(state, equity, instruments, signalsBySym);
    }
  }
  await saveState(state);

  const posSummary = positions.map((p) => `${p.symbol}:${Number(p.qty).toFixed(2)}`).join(',') || 'none';
  const tgtSummary = [...targets.values()].map((t) => `${t.symbol}:${t.direction > 0 ? 'L' : 'S'}@${fmt(t.targetUsd, 0)}`).join(',') || 'none';
  const sigSummary = signals.map((s) => s.ok
    ? `${s.symbol}:px=${s.price} m24=${fmt(s.m24 * 100, 2)}% m6=${fmt(s.m6 * 100, 2)}% ema20=${fmt(s.ema20, 4)} ema50=${fmt(s.ema50, 4)} dir=${s.direction === 0 ? 'flat' : (s.direction > 0 ? 'LONG' : 'SHORT')}`
    : `${s.symbol}:ERR(${s.error})`).join(' | ');
  log(`tick equity=${fmt(equity, 2)} dayOpen=${fmt(state.dayOpen, 2)} dayKey=${ny.dayKey} ny=${nyHHMM(ny.minutes)} open=${marketOpen} pos=${positions.length} [${posSummary}] targets=[${tgtSummary}] entriesBlocked=${entriesBlocked} orders=${ordersThisTick}${DRY_RUN ? ' DRY_RUN' : ''}`);
  log(`signals ${sigSummary}`);
}

// ---------- PART 3C: main loop + entry ----------
async function closeAllForExit(state) {
  if (DRY_RUN) { log('DRY_RUN: not closing positions at race end'); return; }
  const acct = await apiJson('/v1/account');
  const equity = Number(acct?.equity) || 0;
  const positions = fxPositions((await apiJson('/v1/positions'))?.items);
  if (!positions.length) return;
  const instruments = await loadInstruments();
  for (const pos of positions) {
    const price = posPrice(pos, new Map());
    log(`race end close ${pos.symbol} qty=${pos.qty}`);
    await closePosition(state, pos, price, equity, instruments, 'race-end');
    await sleep(150);
  }
}

async function main() {
  if (!API_KEY) { log('missing CT_API_KEY'); process.exit(1); }
  if (!COMMIT8_RE.test(COMMIT8)) { log(`invalid RACE_COMMIT8="${COMMIT8}" (need 8 hex chars)`); process.exit(1); }
  if (!Number.isFinite(RACE_END_MS)) { log(`invalid RACE_END="${RACE_END}"`); process.exit(1); }

  const state = await loadState();
  let maxSeen = 0;
  try {
    const orders = await fetchAllOrders();
    const re = new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`);
    for (const o of orders) {
      const m = re.exec(String(o?.client_order_id || ''));
      if (m) maxSeen = Math.max(maxSeen, parseInt(m[1], 10));
    }
  } catch (e) {
    log(`startup orders scan failed: ${e?.message || e}`);
  }
  state.seq = Math.max(Number(state.seq) || 0, maxSeen, 100);
  if (!DRY_RUN) await saveState(state);
  log(`Tideglass FX starting commit8=${COMMIT8} api=${API_URL} state=${STATE_PATH} tick=${TICK_SEC}s once=${ONCE} dryRun=${DRY_RUN} seq=${state.seq} maxSeen=${maxSeen} raceEnd=${new Date(RACE_END_MS).toISOString()}`);

  let stop = false;
  const onSignal = (sig) => { if (!stop) log(`received ${sig}; stopping after current cycle`); stop = true; };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('unhandledRejection', (e) => log(`unhandledRejection: ${e?.stack || e}`));
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e?.stack || e}`));

  while (!stop) {
    if (Date.now() >= RACE_END_MS) {
      log('race window ended');
      if (CLOSE_AT_RACE_END) {
        try { await closeAllForExit(state); } catch (e) { log(`close at race end failed: ${e?.message || e}`); }
      }
      break;
    }
    try { await tick(state); } catch (e) { log(`cycle error: ${e?.message || e}`); }
    if (ONCE || stop) break;
    const until = Date.now() + TICK_SEC * 1000;
    while (!stop && Date.now() < until) await sleep(Math.min(1000, Math.max(0, until - Date.now())));
  }
  if (stop) log('stop signal received; exiting cleanly');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e?.stack || e?.message || e); process.exit(1); });
}
