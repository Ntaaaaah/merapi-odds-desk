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
// Sizing (revised 29 Dec 2026): stake $500 per event, at most 44 events,
// total cost cap 22% of equity. The original $1,800 x 14 sizing chased the
// top-10 cutoff (raw ~ +$658) with concentrated stakes, but the submission
// tag gate requires >= 80% of orders to carry the final commit tag: the 13
// orders placed under the previous commit stop counting after this fix
// lands, so >= 52 fresh tagged orders are needed before the deadline
// (52/65) — unreachable at 14 events. $500 x 44 plus trims of the oversized
// legacy positions (see TRIM below) generates that order flow honestly
// while spreading risk across far more independent events; the 22% cost
// cap still bounds the worst case well away from ruin. Events resolving
// before the race deadline are preferred (profit realized and recycled);
// correlated questions (shared entity or event stem) are deduped so one
// news event cannot take down several stakes at once.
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

const STAKE_USD = 500;
const MAX_EVENTS = 44;
const COST_CAP_FRAC = 0.22;
const PRICE_MIN = 0.82;
const PRICE_MAX = 0.92;
const LIMIT_MAX = 0.93;
const TP_PRICE = 0.97;
const MIN_VOL24 = 5000;
const TRIM_TRIGGER_MULT = 1.3; // trim when cost basis > 1.3x stake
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
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
// GET-only retry (29 Dec 2026: cycles kept timing out at 30s). Safe for
// idempotent reads like account/positions. Order POSTs NEVER go through
// here — a blind retry could double an order; placeOrder burns its seq
// before sending and a failed POST is logged, not resent.
async function apiGet(path) {
  try {
    return await api(path);
  } catch (err) {
    log(`GET ${path} failed (${err.message}); retrying once`);
    return api(path);
  }
}
async function gamma(path) {
  const res = await fetch(`${GAMMA}${path}`, { signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`gamma HTTP ${res.status} ${path}`);
  return res.json();
}

// ---------- candidate selection ----------
// Correlation dedupe (fixed 29 Dec 2026 after three correlated pairs slipped
// through: Fed +25bps YES / no-change NO, two Cuba custody questions, and
// OpenAI vs Google best-AI-model). The old rule (>= 2 shared non-stop words)
// was both too weak (synonyms/stems missed, e.g. "increases" vs "no change"
// sharing only the event stem) and too crude (generic words counted).
// New rule, two layers:
//   1. Entities: capitalized names/acronyms in the question (Fed, Cuba,
//      OpenAI, AI, Castro, Diaz-Canel). Sharing ONE specific entity blocks.
//   2. Event stems: stemmed content words with generic market/politics
//      vocabulary removed (election, president, win, above, ... never
//      block). Sharing >= 2 stems blocks, so "interest rates" or
//      "taken into custody" or "best AI model" count as one event even
//      when the named actors differ.
// Already-held correlated pairs are NOT force-sold by this; it only gates
// new entries.
const STOP = new Set(['will', 'the', 'by', 'on', 'in', 'of', 'to', 'a', 'an', 'be', 'have', 'has', 'at', 'end', 'december', '2026', '2027', '2028', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'than', 'more', 'before', 'after', 'during', 'this', 'that', 'with', 'from', 'into', 'over', 'under', 'per', 'for', 'and', 'or', 'not', 'no', 'yes']);
const GENERIC = new Set(['election', 'president', 'presidential', 'win', 'wins', 'winner', 'winning', 'candidate', 'party', 'vote', 'votes', 'voting', 'poll', 'above', 'below', 'price', 'market', 'reach', 'hit', 'close', 'open', 'first', 'next', 'new', 'best', 'top', 'high', 'low', 'change', 'announce', 'announced', 'say', 'says', 'get', 'gets', 'take', 'takes', 'make', 'makes', 'go', 'goes', 'come', 'year', 'month', 'week', 'day', 'time', 'one', 'two', 'three']);
function stem(w) {
  let s = w.toLowerCase();
  if (s.length > 4 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('es')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}
function familyOf(q) {
  const raw = String(q || '').replace(/[^A-Za-z0-9\- ]/g, ' ').split(/\s+/).filter(Boolean);
  const entities = new Set();
  const stems = new Set();
  raw.forEach((tok, i) => {
    const lower = tok.toLowerCase();
    // Entity: capitalized token that is not a generic/stop word. The first
    // token counts too when it is a name/acronym (e.g. "Fed increases..."),
    // but sentence starters like "Will" are stop words and excluded.
    const capitalized = /^[A-Z]/.test(tok) && tok !== tok.toUpperCase() ? i > 0 || !STOP.has(lower) : /^[A-Z0-9]{2,}$/.test(tok);
    for (const part of lower.split('-')) {
      if (part.length < 2 || !/[a-z]/.test(part)) continue; // pure numbers are not entities/stems
      if (capitalized && !STOP.has(part) && !GENERIC.has(part)) entities.add(stem(part));
      if (part.length > 2 && !STOP.has(part) && !GENERIC.has(part)) stems.add(stem(part));
    }
  });
  return { entities, stems };
}
function correlated(a, b) {
  for (const e of a.entities) if (b.entities.has(e)) return true;
  let shared = 0;
  for (const w of a.stems) if (b.stems.has(w)) { shared += 1; if (shared >= 2) return true; }
  return false;
}

// Held-position quotes (fixed 29 Dec 2026): TRIM/TP used to read the bid
// from the favorite-candidate map, which only holds markets still priced
// 0.82-0.92 passing the volume/spread filters and resolving in the top 80.
// A legacy position that drifted out of band (or flipped so the held side
// is no longer the favorite) therefore had no bid at all and could never
// be trimmed, leaving cost above the 22% cap and blocking new entries.
// The same gamma scan now also indexes EVERY scanned market by question
// with no favorite filter, and the held quote is the bid for the side
// actually held: gamma bestBid/bestAsk are quoted for Yes, so the No bid
// is 1 - bestAsk. No matching market or no valid bid -> no quote, and
// TRIM/TP stay skipped (never sell blind). Entry selection is unchanged.
function heldSideOf(symbol) {
  const side = String(state.held[symbol]?.side || '').toLowerCase();
  if (side === 'yes' || side === 'no') return side;
  // Legacy held entries carry only {question}, so the side must come from
  // the symbol. predicted.gg symbols end in _YES.POLYMARKET /
  // _NO.POLYMARKET (venue suffix after the side), not bare _YES/_NO, so
  // accept the side token before an optional ".venue" suffix as well as
  // at the very end. Anchoring to the end keeps a _YES/_NO token earlier
  // in the symbol from being mistaken for the held side.
  if (/_YES(?:\.[^.]+)?$/i.test(symbol)) return 'yes';
  if (/_NO(?:\.[^.]+)?$/i.test(symbol)) return 'no';
  return null;
}
function heldBid(market, side) {
  if (!market || !side) return null;
  const raw = side === 'yes' ? Number(market.bestBid) : 1 - Number(market.bestAsk);
  if (!Number.isFinite(raw) || raw <= 0 || raw >= 1) return null;
  // Round away float dust (1 - 0.02 = 0.979999...) so bid - 0.01 floors to
  // the intended cent instead of one cent low.
  return Math.round(raw * 10000) / 10000;
}
function heldQuotes(positions, marketsByQuestion) {
  const quotes = new Map();
  for (const p of positions) {
    const question = state.held[p.symbol]?.question;
    if (!question) continue;
    const side = heldSideOf(p.symbol);
    const bid = heldBid(marketsByQuestion.get(question), side);
    if (bid !== null) quotes.set(p.symbol, { question, side, bid });
  }
  return quotes;
}

async function scanGamma() {
  const out = [];
  const marketsByQuestion = new Map();
  // Gamma pages fetched in parallel (was 5-8 sequential 30s-timeout calls,
  // the main source of cycle timeouts). A failed page is skipped and
  // logged; only a total failure aborts the scan.
  const offsets = [0, 100, 200, 300, 400, 500, 600, 700];
  const pages = await Promise.allSettled(offsets.map((off) =>
    gamma(`/markets?active=true&closed=false&limit=100&offset=${off}&order=volume24hr&ascending=false`)));
  let okPages = 0;
  for (const [i, page] of pages.entries()) {
    if (page.status !== 'fulfilled' || !Array.isArray(page.value)) {
      log(`gamma page offset=${offsets[i]} failed: ${page.reason?.message || 'bad payload'}`);
      continue;
    }
    okPages += 1;
    for (const m of page.value) {
      // Index before any favorite filter: held quotes need markets that
      // have drifted out of the 0.82-0.92 band or failed vol/spread.
      // First hit wins (pages are volume-descending).
      if (m.question && !marketsByQuestion.has(m.question)) marketsByQuestion.set(m.question, m);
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
        family: familyOf(m.question),
      });
    }
  }
  if (okPages === 0) throw new Error('gamma scan: all pages failed');
  // in-window resolution first, then liquidity
  out.sort((a, b) => (b.resolvesInWindow - a.resolvesInWindow) || (b.vol24 - a.vol24));
  return { cands: out, marketsByQuestion };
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
  const [account, posPage] = await Promise.all([apiGet('/v1/account'), apiGet('/v1/positions')]);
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

  const { cands, marketsByQuestion } = await scanGamma();
  await resolveSymbols(cands.slice(0, 80));
  // Held quotes come from the unfiltered scan (see heldQuotes), NOT from
  // the favorite-candidate map: out-of-band or side-flipped positions
  // still get a correct-side bid, and a missing quote means no TP/TRIM.
  const heldBySymbol = heldQuotes(positions, marketsByQuestion);
  // One diagnostic line per cycle: a shortfall here means TP/TRIM are
  // skipping positions for lack of a quote (never sell blind).
  log(`heldQuotes=${heldBySymbol.size}/${positions.length}`);

  // TP: held-side bid now >= 0.97 -> sell whole holding, recycle stake
  const tpSold = new Set();
  for (const p of positions) {
    const c = heldBySymbol.get(p.symbol);
    if (!c || c.bid < TP_PRICE) continue;
    if (now - (state.lastOrderAt[p.symbol] || 0) < ORDER_COOLDOWN_MS) continue;
    try {
      await placeOrder({ symbol: p.symbol, side: 'sell', type: 'limit', qty: String(Math.abs(Number(p.qty))), limit_price: '0.96' });
      delete state.held[p.symbol]; saveState();
      tpSold.add(p.symbol);
      log(`TP sell ${p.symbol} bid=${c.bid.toFixed(3)}`);
    } catch (err) { log(`TP refused ${p.symbol}: ${err.message}`); }
  }

  // TRIM (29 Dec 2026): legacy positions were sized at the old $1,800
  // stake. Any position whose cost basis exceeds 1.3x the new $500 stake
  // is sold down to ~one stake, freeing cost-cap room for diversified new
  // entries. Marketable limit at held-side bid - 0.01 (unfiltered held
  // quote, so out-of-band positions trim too), 30-min cooldown per symbol,
  // at most one trim per symbol per cycle, and only when that quote was
  // found in the gamma scan — never trim blind. Correlated legacy
  // pairs are trimmed by size only, never force-closed by the dedupe.
  const trimmed = new Set();
  for (const p of positions) {
    if (tpSold.has(p.symbol) || trimmed.has(p.symbol)) continue;
    const qty = Math.abs(Number(p.qty));
    const avg = Number(p.avg_cost ?? p.avg_entry_price ?? p.average_entry_price ?? 0);
    if (!(qty > 0) || !(avg > 0)) continue;
    const basis = qty * avg;
    if (basis <= TRIM_TRIGGER_MULT * STAKE_USD) continue;
    const c = heldBySymbol.get(p.symbol);
    if (!c || !(c.bid > 0)) continue; // held quote unknown: do not trim blind
    if (now - (state.lastOrderAt[p.symbol] || 0) < ORDER_COOLDOWN_MS) continue;
    const keepQty = Math.floor(STAKE_USD / avg);
    const sellQty = qty - keepQty;
    if (sellQty < 5) continue;
    // +1e-9: float dust would floor bid 0.29 to limit 0.27, not 0.28.
    const limit = Math.max(0.01, Math.floor((c.bid - 0.01 + 1e-9) * 100) / 100);
    trimmed.add(p.symbol);
    try {
      const o = await placeOrder({ symbol: p.symbol, side: 'sell', type: 'limit', qty: String(sellQty), limit_price: limit.toFixed(2) });
      if (Number(o.filled_qty) > 0) cost -= Math.min(basis, Number(o.filled_qty) * avg);
      log(`TRIM ${p.symbol} basis=${basis.toFixed(0)} sell=${sellQty} keep=${keepQty} bid=${c.bid.toFixed(3)} limit=${limit.toFixed(2)}`);
    } catch (err) { log(`TRIM refused ${p.symbol}: ${err.message}`); }
  }

  const noEntry = RACE_END - now <= 6 * 3600 * 1000;
  let entered = 0;
  if (!noEntry) {
    const heldFamilies = positions.map((p) => familyOf(state.held[p.symbol]?.question || ''));
    for (const c of cands) {
      if (positions.length + entered >= MAX_EVENTS) break;
      if (cost + STAKE_USD > COST_CAP_FRAC * equity) break;
      if (!c.symbol || heldSymbols.has(c.symbol)) continue;
      if (now - (state.lastOrderAt[c.symbol] || 0) < ORDER_COOLDOWN_MS) continue;
      if (heldFamilies.some((f) => correlated(f, c.family))) continue;
      const limit = Math.min(LIMIT_MAX, Math.ceil((c.ask + 0.005) * 100) / 100);
      if (limit < c.ask) continue;
      const qty = Math.floor(STAKE_USD / limit);
      if (qty < 5) continue;
      // Reserve symbol + family + cost slot SYNCHRONOUSLY before awaiting
      // the order. The old code reserved only after the fill returned, so
      // a correlated second question could pass the dedupe check while the
      // first order was still in flight. Roll the reservation back if the
      // order is refused or does not fill.
      heldSymbols.add(c.symbol);
      heldFamilies.push(c.family);
      cost += STAKE_USD;
      entered += 1;
      const rollback = () => {
        heldSymbols.delete(c.symbol);
        const i = heldFamilies.indexOf(c.family);
        if (i >= 0) heldFamilies.splice(i, 1);
        cost -= STAKE_USD;
        entered -= 1;
      };
      try {
        const o = await placeOrder({ symbol: c.symbol, side: 'buy', type: 'limit', qty: String(qty), limit_price: limit.toFixed(2) });
        if (Number(o.filled_qty) > 0) {
          state.held[c.symbol] = { question: c.question, side: c.side, entry: limit, endDate: c.endDate, at: new Date().toISOString() };
          saveState();
          log(`ENTER ${c.side} ${c.fav.toFixed(3)} vol24=${Math.round(c.vol24)} end=${c.endDate.slice(0, 10)} "${c.question}"`);
        } else {
          rollback();
          log(`ENTER unfilled, reservation rolled back "${c.question}"`);
        }
      } catch (err) {
        rollback();
        log(`ENTER refused, reservation rolled back "${c.question}": ${err.message}`);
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
