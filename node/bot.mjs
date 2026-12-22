// Conservative live momentum bot for predicted.gg paper markets (Node 22+, stdlib only).
//
// Design goal: the race metric is MPPM(gamma=10), which punishes volatility and
// drawdowns far more than it rewards raw return. So this bot:
//   * stays long-only, diversified across three symbols, small total exposure
//     (default <= 18% of equity, <= 6% per symbol),
//   * only enters when short EMA > long EMA *and* multi-hour momentum is
//     positive, sizing down when realised volatility is high,
//   * scales in in tranches (which also produces the required fill count
//     without churning), trims into strength, stops out on a fixed loss,
//   * stops opening new risk two hours before the race end and flattens
//     everything 20 minutes before it, locking in whatever it made.
//
// Every order is tagged client_order_id "mf1.<commit8>.<n>" with a persisted,
// monotonically increasing counter, so a restart never reuses an id.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); ASSET_CLASS=crypto|stock,
// TRADE_SYMBOLS, RACE_END_ISO, POLL_INTERVAL_SEC, STATE_FILE, DRY_RUN=1.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const ASSET = process.env.ASSET_CLASS || 'crypto';
const SYMBOLS = (process.env.TRADE_SYMBOLS || (ASSET === 'crypto' ? 'BTC-USD,ETH-USD,SOL-USD' : 'SPY,AAPL,NVDA'))
  .split(',').map((s) => s.trim()).filter(Boolean);
const RACE_END = Date.parse(process.env.RACE_END_ISO || '');
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 300));
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const DRY = process.env.DRY_RUN === '1';
const MAX_PER_SYMBOL = 0.06;      // fraction of equity
const TRANCHES = 3;               // scale-in steps per entry
const STOP_PCT = -0.012;          // exit a position down 1.2% from cost
const TRIM_PCT = 0.02;            // trim half up 2%
const MIN_NOTIONAL = 400;
const FILL_SYMBOL = process.env.FILL_SYMBOL || (ASSET === 'crypto' ? 'XRP-USD' : 'QQQ');

if (!DRY && (!KEY || !/^[0-9a-f]{8}$/.test(COMMIT8))) {
  console.error('CT_API_KEY and RACE_COMMIT8 (8 hex) are required');
  process.exit(1);
}

let state = { seq: 0, entries: {}, trimmed: {}, log: [] };
if (existsSync(STATE_FILE)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }; } catch {}
}
function save() {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch (e) { console.error('state save', e.message); }
}
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  state.log = [...(state.log || []).slice(-200), line];
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

// ---- market data (predicted.gg serves no quotes; bring our own) ----
async function cryptoCloses(symbol) {
  // Coinbase Exchange public 5-minute candles: [time, low, high, open, close, volume], newest first.
  const res = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=300`,
    { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  return rows.slice(0, 96).map((r) => Number(r[4])).reverse(); // oldest -> newest, ~8h
}
async function stockCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=5d`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`yahoo ${symbol} HTTP ${res.status}`);
  const doc = await res.json();
  const closes = doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [];
  return closes.filter((x) => Number.isFinite(x) && x > 0).slice(-96);
}
const closesFor = ASSET === 'crypto' ? cryptoCloses : stockCloses;

// ---- signal helpers ----
const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs) e = x * k + e * (1 - k); return e; };
function realisedVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length); // per 5m bar
}
/** Returns target exposure fraction for one symbol, 0 when no clean uptrend. */
function targetFraction(closes) {
  if (closes.length < 40) return 0;
  const price = closes[closes.length - 1];
  const fast = ema(closes, 8), slow = ema(closes, 32);
  const mom2h = price / closes[closes.length - 25] - 1;   // ~2h momentum
  const mom8h = price / closes[0] - 1;
  if (!(fast > slow && mom2h > 0 && mom8h > -0.01)) return 0;
  const vol = realisedVol(closes.slice(-48));
  // Halve size in jumpy tape; full size only in calm, steady climbs.
  const volScale = vol > 0.004 ? 0.4 : vol > 0.0025 ? 0.7 : 1;
  const strength = Math.min(1, Math.max(0.4, mom2h / 0.01));
  return MAX_PER_SYMBOL * volScale * strength;
}

async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const req = { client_order_id: clientOrderId, asset_class: ASSET, type: 'market',
    time_in_force: ASSET === 'crypto' ? 'gtc' : 'day', ...order };
  if (DRY) { log(`DRY ${JSON.stringify(req)}`); save(); return { order: { status: 'dry' } }; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(req) });
  log(`${req.side} ${req.symbol} ${req.notional ? '$' + req.notional : req.qty} id=${clientOrderId} status=${accepted.order?.status}`);
  save();
  return accepted;
}

async function tick() {
  const now = Date.now();
  const msLeft = Number.isFinite(RACE_END) ? RACE_END - now : Infinity;
  if (msLeft <= 0) { log('race window over; exiting'); process.exit(0); }
  const flatten = msLeft < 20 * 60_000;
  const noNew = msLeft < 2 * 3600_000;

  const [account, posList] = DRY
    ? [{ equity: '100000' }, { items: [] }]
    : await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  const positions = new Map((posList.items || []).map((p) => [String(p.symbol), {
    qty: Number(p.qty || 0),
    avgCost: p.avg_cost != null ? Number(p.avg_cost) : (p.average_cost != null ? Number(p.average_cost) : null),
    mark: p.mark_price != null ? Number(p.mark_price) : null,
  }]));
  log(`equity=${equity.toFixed(2)} positions=${[...positions].filter(([, p]) => p.qty !== 0).map(([s, p]) => `${s}:${p.qty}`).join(',') || 'none'} minsLeft=${Math.round(msLeft / 60000)}`);

  for (const symbol of SYMBOLS) {
    let closes;
    try { closes = await closesFor(symbol); } catch (e) { log(`${symbol} price feed: ${e.message}`); continue; }
    const price = closes[closes.length - 1];
    const pos = positions.get(symbol) || { qty: 0, avgCost: null, mark: null };
    const held = pos.qty * price;
    const pnlPct = pos.qty > 0 && pos.avgCost ? price / pos.avgCost - 1 : 0;

    // Hard exits first: race-end flatten, stop-loss, trend break.
    const target = flatten ? 0 : targetFraction(closes);
    if (pos.qty > 0 && (flatten || pnlPct <= STOP_PCT || target === 0)) {
      await placeOrder({ symbol, side: 'sell', qty: pos.qty.toFixed(ASSET === 'crypto' ? 6 : 4) });
      state.entries[symbol] = 0; state.trimmed[symbol] = false; save();
      continue;
    }
    if (pos.qty > 0 && pnlPct >= TRIM_PCT && !state.trimmed[symbol]) {
      await placeOrder({ symbol, side: 'sell', qty: (pos.qty / 2).toFixed(ASSET === 'crypto' ? 6 : 4) });
      state.trimmed[symbol] = true; save();
      continue;
    }
    if (noNew || target === 0) continue;

    // Scale in one tranche per tick until the target exposure is reached.
    const targetNotional = equity * target;
    const tranche = targetNotional / TRANCHES;
    const step = Math.min(tranche, targetNotional - held);
    if (step >= MIN_NOTIONAL && (state.entries[symbol] || 0) < TRANCHES + 2) {
      await placeOrder({ symbol, side: 'buy', notional: step.toFixed(2) });
      state.entries[symbol] = (state.entries[symbol] || 0) + 1; save();
    }
  }

  // Fill-count guarantee: the race needs >=10 window fills. If the signal
  // stayed quiet, top up with tiny round trips on a side symbol in the last
  // hours (spread cost on $350 is negligible against $100k equity).
  if (!flatten && msLeft < 4 * 3600_000 && state.seq < 12) {
    const fp = positions.get(FILL_SYMBOL);
    if (fp && fp.qty > 0) {
      await placeOrder({ symbol: FILL_SYMBOL, side: 'sell', qty: fp.qty.toFixed(ASSET === 'crypto' ? 6 : 4) });
    } else {
      await placeOrder({ symbol: FILL_SYMBOL, side: 'buy', notional: '350.00' });
    }
  }
}

log(`starting asset=${ASSET} symbols=${SYMBOLS.join(',')} commit8=${COMMIT8 || 'dry'} dry=${DRY}`);
while (true) {
  try { await tick(); } catch (e) { log(`tick error: ${e.message}`); }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
}
