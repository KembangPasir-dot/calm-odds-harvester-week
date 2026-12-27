// Calm Odds Harvester: live prediction-market bot for predicted-predictions-week-01.
// Paper trading on predicted.gg. Prices come from Polymarket's public Gamma/CLOB APIs
// (predicted.gg itself publishes no quotes). Every race order is tagged
// client_order_id "mf1.<commit8>.<n>".
//
// Idea: MPPM(gamma=10) punishes variance hard, so harvest the favorite-longshot
// bias calmly. Hold a diversified basket of liquid favorites priced 0.82-0.97
// with tight books, a few mid-priced momentum contracts, strict per-market and
// gross caps, profit-taking near 0.985, a hard stop, and a full flatten well
// before the race deadline with retries until flat.
//
// Env: CT_API_KEY, RACE_COMMIT8 required. Optional: PREDICTED_API_URL,
// POLL_INTERVAL_SEC (default 300), STATE_FILE, HEARTBEAT_FILE, DRY_RUN=1, ONCE=1.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEADLINE_MS = Date.parse('2027-01-02T23:47:00Z');
export const FLATTEN_MS = DEADLINE_MS - 6 * 3600_000; // start flattening 6h early
export const NO_NEW_MS = DEADLINE_MS - 30 * 3600_000; // no fresh entries in last 30h
const FAV_MIN = 0.75;
const FAV_MAX = 0.97;
const MID_MIN = 0.35;
const MID_MAX = 0.75;
const MAX_SPREAD = 0.04;
const PER_MARKET_FRAC = 0.06;
const MID_FRAC = 0.03;
const GROSS_FRAC = 0.60;
const MAX_POSITIONS = 14;
const TAKE_PROFIT = 0.985;
const STOP_DROP = 0.12; // relative fall from entry price
const MIN_NOTIONAL = 250; // dollars; far above the 5-contract minimum

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const log = (...a) => console.log(`[${stamp()}]`, ...a);

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(20_000),
        headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}` },
  });
}

// predicted.gg names a contract from the Polymarket slug plus the outcome side.
export function symbolFor(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let base = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const room = 64 - suffix.length;
  if (base.length > room) {
    const tag = createHash('sha256').update(`${base}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    base = `${base.slice(0, room - 9).replace(/_+$/, '')}_${tag}`;
  }
  return base + suffix;
}

const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

// Top Polymarket markets by 24h volume, both outcome tokens mapped to symbols.
async function gammaMarkets(pages = 10) {
  const out = [];
  for (let page = 0; page < pages; page++) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${page * 100}`,
    );
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const volume = Number(m.volume24hr) || 0;
      const endsAt = Date.parse(m.endDate);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        out.push({ symbol: symbolFor(m.slug, side, tokens[i]), token: tokens[i], slug: m.slug, side, volume, endsAt });
      }
    }
    if (markets.length < 100) break;
  }
  return out;
}

async function booksFor(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        const bid = Math.max(...bids);
        const ask = Math.min(...asks);
        books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
      }
    }
  }
  return books;
}

async function tradableSymbols(state) {
  const symbols = new Set();
  let cursor = '';
  do {
    const page = await api(state, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only) symbols.add(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return symbols;
}

// Rank candidates: favorites first (tight book, high volume, ends after the
// deadline so the contract cannot resolve against us mid-race), then a few
// mid-priced contracts for momentum. One side per market slug.
export function rankCandidates(contracts, books, tradable, nowMs) {
  const seenSlug = new Set();
  const favorites = [];
  const mids = [];
  const sorted = [...contracts].sort((a, b) => b.volume - a.volume);
  for (const c of sorted) {
    if (!tradable.has(c.symbol) || seenSlug.has(c.slug)) continue;
    const book = books.get(c.token);
    if (!book || book.spread > MAX_SPREAD) continue;
    if (!(c.endsAt > DEADLINE_MS)) continue;
    if (book.mid >= FAV_MIN && book.mid <= FAV_MAX) {
      favorites.push({ ...c, ...book, kind: 'favorite' });
      seenSlug.add(c.slug);
    } else if (book.mid >= MID_MIN && book.mid <= MID_MAX && book.spread <= 0.02) {
      mids.push({ ...c, ...book, kind: 'mid' });
      seenSlug.add(c.slug);
    }
  }
  return { favorites, mids };
}

export function targetNotional(kind, equity) {
  return equity * (kind === 'favorite' ? PER_MARKET_FRAC : MID_FRAC);
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { entries: {}, seq: Math.floor(Date.now() / 1000), fills: 0 };
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 1));
  renameSync(tmp, path);
}

function heartbeat(path, note) {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${stamp()} ${note}\n`);
  } catch { /* heartbeat must never kill the bot */ }
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', type: 'market', ...order };
  if (state.dryRun) {
    log('DRY', JSON.stringify(body));
    return { dry: true };
  }
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status ?? 'accepted';
  log(`${body.side} ${body.notional ? `$${body.notional}` : body.qty} ${body.symbol} id=${clientOrderId} status=${status}`);
  if (status === 'filled' || status === 'partially_filled') state.fills += 1;
  return accepted;
}

async function cycle(state) {
  const now = Date.now();
  const [account, posDoc] = await Promise.all([api(state, '/v1/account'), api(state, '/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) }]));
  const held = [...positions].filter(([, p]) => p.qty > 0);
  const phase = now >= FLATTEN_MS ? 'flatten' : now >= NO_NEW_MS ? 'hold-only' : 'harvest';
  log(`phase=${phase} equity $${equity.toFixed(2)} cash $${Number(account.cash).toFixed(2)} positions ${held.length ? held.map(([s, p]) => `${s}:${p.qtyText}`).join(' ') : 'none'} fills~${state.fills}`);
  heartbeat(state.heartbeatFile, `${phase} equity=${equity.toFixed(2)} positions=${held.length}`);

  // Prices for everything held, plus fresh candidates while harvesting.
  const contracts = await gammaMarkets();
  const bySymbol = new Map(contracts.map((c) => [c.symbol, c]));
  const heldTokens = held.map(([s]) => bySymbol.get(s)?.token).filter(Boolean);
  let candidates = { favorites: [], mids: [] };
  let books;
  if (phase === 'harvest') {
    const tradable = await tradableSymbols(state);
    const relevant = contracts.filter((c) => tradable.has(c.symbol));
    books = await booksFor([...new Set([...relevant.map((c) => c.token), ...heldTokens])]);
    candidates = rankCandidates(contracts, books, tradable, now);
  } else {
    books = await booksFor(heldTokens);
  }
  const priceOf = (symbol) => {
    const c = bySymbol.get(symbol);
    return c ? books.get(c.token) : undefined;
  };

  // Exits first: flatten window, take-profit, hard stop.
  for (const [symbol, pos] of held) {
    const book = priceOf(symbol);
    const entry = state.entries[symbol];
    let reason = null;
    if (phase === 'flatten') reason = 'flatten';
    else if (book && book.bid >= TAKE_PROFIT) reason = 'take-profit';
    else if (book && entry && book.mid < entry.price * (1 - STOP_DROP)) reason = 'stop';
    if (!reason) continue;
    try {
      await placeOrder(state, { symbol, side: 'sell', qty: pos.qtyText });
      log(`exit ${symbol} (${reason})`);
      delete state.entries[symbol];
    } catch (err) {
      log(`exit failed ${symbol} (${reason}): ${err.message} — will retry next cycle`);
    }
  }
  if (phase !== 'harvest') return;

  // Entries: fill the basket up to caps. Favorites first, then up to 3 mids.
  // Mid-priced contracts need momentum: only buy when the mid price is above
  // where it stood last cycle (tracked in state.history), so we never catch a
  // falling contract. Favorites are bought on sight; their edge is the bias.
  const grossNow = held.reduce((sum, [s, p]) => sum + p.qty * (priceOf(s)?.mid ?? state.entries[s]?.price ?? 0), 0);
  let gross = grossNow;
  let slots = MAX_POSITIONS - held.length;
  const queue = [...candidates.favorites.slice(0, 12), ...candidates.mids.slice(0, 4)];
  for (const cand of queue) {
    if (slots <= 0) break;
    if (positions.get(cand.symbol)?.qty > 0) continue;
    if (cand.kind === 'mid') {
      const prev = state.history[cand.symbol];
      if (!(prev && cand.mid > prev)) continue;
    }
    const notional = Math.min(targetNotional(cand.kind, equity), equity * GROSS_FRAC - gross);
    if (notional < MIN_NOTIONAL) continue;
    try {
      await placeOrder(state, { symbol: cand.symbol, side: 'buy', notional: notional.toFixed(2) });
      state.entries[cand.symbol] = { price: cand.ask, kind: cand.kind, at: stamp() };
      gross += notional;
      slots -= 1;
    } catch (err) {
      log(`buy refused ${cand.symbol}: ${err.message}`);
    }
  }
  // Remember candidate mids for next cycle's momentum check.
  for (const cand of [...candidates.favorites, ...candidates.mids]) {
    state.history[cand.symbol] = cand.mid;
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = process.env.STATE_FILE?.trim() || new URL('./bot-state.json', import.meta.url).pathname;
  const saved = loadState(stateFile);
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    heartbeatFile: process.env.HEARTBEAT_FILE?.trim() || '',
    entries: saved.entries ?? {},
    history: saved.history ?? {},
    seq: Math.max(saved.seq ?? 0, Math.floor(Date.now() / 1000)),
    fills: saved.fills ?? 0,
  };
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  log(`Calm Odds Harvester up: commit8=${commit8} poll=${pollSec}s dry=${state.dryRun} deadline=${new Date(DEADLINE_MS).toISOString()}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error (continuing): ${err.message}`);
      heartbeat(state.heartbeatFile, 'cycle-error');
    }
    saveState(stateFile, { entries: state.entries, history: state.history, seq: state.seq, fills: state.fills });
    if (process.env.ONCE === '1') break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
