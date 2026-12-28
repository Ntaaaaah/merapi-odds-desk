// Merapi Odds Desk — live bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Strategy (audit 27 Dec 2026 + top-10 sizing 29 Dec 2026):
// Buy the FAVORITE side of liquid Polymarket binary markets priced 0.82-0.92
// and hold to resolution. Monte Carlo in the audit showed favorites 0.82-0.93
// beat mid-priced 0.60-0.80 contracts at every assumed edge, and tight
// TP/SL brackets destroy the edge (hold P(score>0) 63% -> bracket 50% ->
// 35% after spread). So: no stop-loss, take profit only at >= 0.97 where
// the remaining upside no longer pays for resolution risk, then recycle.
//
// Sizing for the top-10 chase (cutoff raw ~ +$658 on $100k paper equity):
// stake $1,800 per event (1.8% NAV), at most 14 events, total cost cap 22%
// of equity. At p=0.88, 12 events x $2,000 gives P(net > $658) ~ 57% under
// fair pricing; smaller stakes across more events lower that probability
// (20 x $1,000 -> ~29%) because the win payoff per event shrinks faster
// than diversification helps. Worst case (all lose) is bounded by the 22%
// cost cap — liquidation/ruin (-100) is arithmetically out of reach.
// Events resolving before the race deadline are preferred (profit is
// realized and recycled); correlated questions (same family words) are
// deduped so one news event cannot take down several stakes at once.
//
// Execution rules:
//   - Prediction-market contracts only (asset_class "prediction").
//   - Every order tagged client_order_id = mf1.<commit8>.<n>; n persisted
//     BEFORE sending, resumed above anything on the tape after restart.
//   - Limit buys at gamma best ask + 0.01 max (price_increment 0.01),
//     never above 0.93: paying 1-2 cents over the ask erases the edge.
//   - One order per symbol per 30 minutes; a symbol already held is never
//     added to. Volume cap refusals are logged, not retried blindly.
//   - No new entries in the last 6 hours before RACE_END.
//
// Env: CT_API_KEY, RACE_COMMIT8, PREDICTED_API_URL, BOT_STATE, POLL_SEC,
//      RACE_END (default 2027-01-02T23:47:00Z), ONCE=1.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const GAMMA = 'https://gamma-api.polymarket.com';
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || new URL('./bot-state.json', import.meta.url).pathname;
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC) || 300);
const RACE_END = Date.parse(process.env.RACE_END || '2027-01-02T23:47:00Z');
const ONCE = process.env.ONCE === '1';

if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const STAKE_USD = 1800;
const MAX_EVENTS = 14;
const COST_CAP_FRAC = 0.22;
const PRICE_MIN = 0.82;
const PRICE_MAX = 0.92;
const LIMIT_MAX = 0.93;
const TP_PRICE = 0.97;
const MIN_VOL24 = 10000;
const ORDER_COOLDOWN_MS = 30 * 60 * 1000;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { seq: 0, fills: 0, held: {}, symbolMap: {}, lastOrderAt: {}, ...s };
  } catch {
    return { seq: 0, fills: 0, held: {}, symbolMap: {}, lastOrderAt: {} };
  }
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function gamma(path) {
  const res = await fetch(`${GAMMA}${path}`, { signal: AbortSignal.timeout(30_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`gamma HTTP ${res.status} ${path}`);
  return res.json();
}

// ---------- candidate selection ----------
const STOP = new Set(['will', 'the', 'by', 'on', 'in', 'of', 'to', 'a', 'an', 'be', 'win', 'have', 'at', 'end', 'december', '2026', '2027', '2028', 'january', 'february', 'march', 'june', 'above', 'below', 'than', 'more']);
function familyWords(q) {
  return new Set(q.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)));
}
function correlated(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared >= 2;
}

async function candidates() {
  const out = [];
  for (let off = 0; off < 500; off += 100) {
    const markets = await gamma(`/markets?active=true&closed=false&limit=100&offset=${off}&order=volume24hr&ascending=false`);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      let prices;
      try { prices = JSON.parse(m.outcomePrices).map(Number); } catch { continue; }
      if (prices.length !== 2 || prices.some((p) => !(p > 0 && p < 1))) continue;
      const side = prices[0] >= prices[1] ? 'yes' : 'no';
      const fav = Math.max(...prices);
      if (fav < PRICE_MIN || fav > PRICE_MAX) continue;
      if ((m.volume24hr || 0) < MIN_VOL24) continue;
      // spread on the favorite side: gamma bestBid/bestAsk are for Yes
      const ask = side === 'yes' ? Number(m.bestAsk) : 1 - Number(m.bestBid);
      const bid = side === 'yes' ? Number(m.bestBid) : 1 - Number(m.bestAsk);
      if (!(ask > 0) || ask - bid > 0.03) continue;
      out.push({
        question: m.question, side, fav, ask, bid,
        vol24: m.volume24hr || 0, endDate: m.endDate || '',
        resolvesInWindow: Date.parse(m.endDate || '') <= RACE_END + 12 * 3600 * 1000,
        words: familyWords(m.question),
      });
    }
  }
  // in-window resolution first, then liquidity
  out.sort((a, b) => (b.resolvesInWindow - a.resolvesInWindow) || (b.vol24 - a.vol24));
  return out;
}

// Map gamma question+side -> predicted.gg symbol, scanning instruments once
// and caching in state. Matching is exact on instrument name + outcome_side.
async function resolveSymbols(cands) {
  const wanted = new Map();
  for (const c of cands) {
    const k = `${c.question}|${c.side}`;
    if (state.symbolMap[k]) c.symbol = state.symbolMap[k];
    else wanted.set(k, c);
  }
  if (wanted.size === 0) return;
  let cursor = null;
  for (let page = 0; page < 60 && wanted.size > 0; page += 1) {
    const q = `/v1/instruments?asset_class=prediction&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const d = await api(q);
    for (const i of d.items || []) {
      const k = `${i.name}|${i.outcome_side}`;
      if (wanted.has(k) && i.tradable && !i.close_only) {
        wanted.get(k).symbol = i.symbol;
        state.symbolMap[k] = i.symbol;
        wanted.delete(k);
      }
    }
    if (!d.has_more) break;
    cursor = d.next_cursor;
  }
  saveState();
}

// ---------- orders ----------
async function placeOrder(body) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  state.lastOrderAt[body.symbol] = Date.now();
  saveState(); // burn seq before sending: never reuse with a different body
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...body }),
  });
  const o = accepted.order || {};
  if (Number(o.filled_qty) > 0) state.fills += 1;
  saveState();
  log(`ORDER ${body.side} ${body.qty} ${body.symbol} @${body.limit_price || 'mkt'} id=${clientOrderId} status=${o.status} filled=${o.filled_qty}`);
  return o;
}

async function resumeSeq() {
  try {
    const page = await api('/v1/orders?limit=200');
    let max = state.seq;
    for (const o of page.items || []) {
      const m = new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`).exec(o.client_order_id || '');
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (max !== state.seq) { log(`seq resumed ${state.seq} -> ${max} from tape`); state.seq = max; saveState(); }
  } catch (err) {
    log(`seq resume scan failed (keeping state seq=${state.seq}): ${err.message}`);
  }
}

// ---------- one cycle ----------
async function cycle() {
  const now = Date.now();
  const [account, posPage] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);
  const positions = (posPage.items || []).filter((p) => Number(p.qty) !== 0);
  const heldSymbols = new Set(positions.map((p) => p.symbol));
  // cost basis of open prediction positions (qty * avg cost when present)
  let cost = 0;
  for (const p of positions) {
    const avg = Number(p.avg_cost ?? p.avg_entry_price ?? p.average_entry_price ?? 0);
    cost += Math.abs(Number(p.qty)) * (avg > 0 ? avg : 0.88);
  }

  const cands = await candidates();
  await resolveSymbols(cands.slice(0, 40));
  const bySymbol = new Map(cands.filter((c) => c.symbol).map((c) => [c.symbol, c]));

  // TP: favorite now >= 0.97 -> sell whole holding, recycle stake
  for (const p of positions) {
    const c = bySymbol.get(p.symbol);
    if (!c || c.bid < TP_PRICE) continue;
    if (now - (state.lastOrderAt[p.symbol] || 0) < ORDER_COOLDOWN_MS) continue;
    try {
      await placeOrder({ symbol: p.symbol, side: 'sell', type: 'limit', qty: String(Math.abs(Number(p.qty))), limit_price: '0.96' });
      delete state.held[p.symbol]; saveState();
      log(`TP sell ${p.symbol} bid=${c.bid.toFixed(3)}`);
    } catch (err) { log(`TP refused ${p.symbol}: ${err.message}`); }
  }

  const noEntry = RACE_END - now <= 6 * 3600 * 1000;
  let entered = 0;
  if (!noEntry) {
    const heldWords = positions.map((p) => familyWords(state.held[p.symbol]?.question || ''));
    for (const c of cands) {
      if (positions.length + entered >= MAX_EVENTS) break;
      if (cost + STAKE_USD > COST_CAP_FRAC * equity) break;
      if (!c.symbol || heldSymbols.has(c.symbol)) continue;
      if (now - (state.lastOrderAt[c.symbol] || 0) < ORDER_COOLDOWN_MS) continue;
      if (heldWords.some((w) => correlated(w, c.words))) continue;
      const limit = Math.min(LIMIT_MAX, Math.ceil((c.ask + 0.005) * 100) / 100);
      if (limit < c.ask) continue;
      const qty = Math.floor(STAKE_USD / limit);
      if (qty < 5) continue;
      try {
        const o = await placeOrder({ symbol: c.symbol, side: 'buy', type: 'limit', qty: String(qty), limit_price: limit.toFixed(2) });
        if (Number(o.filled_qty) > 0) {
          state.held[c.symbol] = { question: c.question, side: c.side, entry: limit, endDate: c.endDate, at: new Date().toISOString() };
          saveState();
          heldSymbols.add(c.symbol);
          heldWords.push(c.words);
          cost += STAKE_USD;
          entered += 1;
          log(`ENTER ${c.side} ${c.fav.toFixed(3)} vol24=${Math.round(c.vol24)} end=${c.endDate.slice(0, 10)} "${c.question}"`);
        }
      } catch (err) {
        log(`ENTER refused "${c.question}": ${err.message}`);
      }
    }
  }
  log(`equity=${equity.toFixed(2)} positions=${positions.length} cost=${cost.toFixed(0)} fills=${state.fills} seq=${state.seq} cands=${cands.length} entered=${entered} phase=${noEntry ? 'NO-ENTRY' : 'TRADE'}`);
}

async function main() {
  log(`Merapi Odds Desk start commit8=${COMMIT8} poll=${POLL_SEC}s race_end=${new Date(RACE_END).toISOString()} state=${STATE_PATH}`);
  await resumeSeq();
  for (;;) {
    try { await cycle(); } catch (err) { log(`cycle error: ${err.message}`); }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
