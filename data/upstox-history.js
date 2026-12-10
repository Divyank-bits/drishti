/**
 * @file upstox-history.js
 * @description Phase 12: fetches 1-minute index candles from the Upstox v3 historical
 *              candle API (no login needed for historical data) and writes them to
 *              intraday_candles. One request per calendar month (API limit for 1m);
 *              1m history starts January 2022.
 */

'use strict';

const axios  = require('axios');
const config = require('../config');
const { getStore, inSession } = require('./intraday-candles');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [UpstoxHistory] [${level}] ${msg}`);
}

const BASE_URL = 'https://api.upstox.com/v3/historical-candle';

// Verified against the live API (Dec 2026)
const INSTRUMENT_KEYS = {
  NIFTY:     'NSE_INDEX|Nifty 50',
  BANKNIFTY: 'NSE_INDEX|Nifty Bank',
  FINNIFTY:  'NSE_INDEX|Nifty Fin Service',
};

const REQUEST_GAP_MS = 300;
const MAX_ATTEMPTS   = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Splits [from, to] into calendar-month chunks: [{ from, to }], dates 'YYYY-MM-DD'.
 */
function monthChunks(from, to) {
  const out = [];
  let cur = from;
  while (cur <= to) {
    const [y, m] = cur.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthEnd = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const end = monthEnd < to ? monthEnd : to;
    out.push({ from: cur, to: end });
    const next = new Date(Date.UTC(y, m, 1));
    cur = next.toISOString().slice(0, 10);
  }
  return out;
}

/**
 * Converts an Upstox candles array ([ts, o, h, l, c, v, oi], newest first) into
 * store rows, oldest first, regular session only.
 * @param {Array} candles
 * @param {string} symbol
 */
function parseUpstoxCandles(candles, symbol) {
  const rows = [];
  for (const c of candles) {
    const [iso, open, high, low, close, volume] = c;
    if (!/\+05:30$/.test(iso)) throw new Error(`Unexpected Upstox timestamp offset: ${iso}`);
    const ts = `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
    if (!inSession(ts)) continue;
    rows.push({ symbol, ts, open, high, low, close, volume: volume || 0, source: 'UPSTOX' });
  }
  rows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return rows;
}

async function fetchChunk(instrumentKey, from, to) {
  const url = `${BASE_URL}/${encodeURIComponent(instrumentKey)}/minutes/1/${to}/${from}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await axios.get(url, { headers: { Accept: 'application/json' }, timeout: 30000 });
      if (res.data.status !== 'success') {
        throw new Error(`status=${res.data.status} ${JSON.stringify(res.data.errors || '')}`);
      }
      return res.data.data.candles || [];
    } catch (err) {
      const status = err.response && err.response.status;
      const body   = err.response && JSON.stringify(err.response.data);
      const retryable = !status || status === 429 || status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        throw new Error(`Upstox ${from}..${to} failed (HTTP ${status || 'n/a'}): ${body || err.message}`);
      }
      log('WARN', `Upstox ${from}..${to} attempt ${attempt} failed (${status || err.message}) — retrying`);
      await sleep(1000 * attempt * attempt);
    }
  }
}

/**
 * Today's 1m candles so far from the Upstox v3 intraday endpoint (no login), session only,
 * oldest first. Returns [] before the session opens.
 * @param {string} symbol
 * @returns {Promise<Array>} store rows (source 'UPSTOX')
 */
async function fetchIntradayToday(symbol) {
  const sym = symbol.toUpperCase();
  const instrumentKey = INSTRUMENT_KEYS[sym];
  if (!instrumentKey) throw new Error(`No Upstox instrument key for ${sym}`);
  const url = `${BASE_URL}/intraday/${encodeURIComponent(instrumentKey)}/minutes/1`;
  const res = await axios.get(url, { headers: { Accept: 'application/json' }, timeout: 15000 });
  if (res.data.status !== 'success') {
    throw new Error(`Upstox intraday status=${res.data.status} ${JSON.stringify(res.data.errors || '')}`);
  }
  return parseUpstoxCandles(res.data.data.candles || [], sym);
}

/**
 * Syncs 1m candles for `symbol` over [from, to] into intraday_candles.
 * Without `from`, resumes at the last stored date (re-fetched, so a partial day is completed).
 * @param {string} symbol
 * @param {object} [opts]
 * @param {string} [opts.from] — 'YYYY-MM-DD'
 * @param {string} [opts.to]   — 'YYYY-MM-DD', default today
 * @param {object} [opts.store]
 * @returns {Promise<{ from:string, to:string, inserted:number, days:number, errors:number }>}
 */
async function syncUpstox(symbol, opts = {}) {
  const sym = symbol.toUpperCase();
  const instrumentKey = INSTRUMENT_KEYS[sym];
  if (!instrumentKey) {
    throw new Error(`No Upstox instrument key for ${sym}. Supported: ${Object.keys(INSTRUMENT_KEYS).join(', ')}`);
  }
  const store = opts.store || getStore();
  const to    = opts.to || new Date().toISOString().slice(0, 10);
  let from    = opts.from || store.lastDate(sym) || config.ORB_UPSTOX_HISTORY_START;
  if (from < config.ORB_UPSTOX_HISTORY_START) {
    log('WARN', `Upstox 1m history starts ${config.ORB_UPSTOX_HISTORY_START}; clamping from ${from}`);
    from = config.ORB_UPSTOX_HISTORY_START;
  }

  let inserted = 0, errors = 0;
  const days = new Set();
  for (const chunk of monthChunks(from, to)) {
    try {
      const rows = parseUpstoxCandles(await fetchChunk(instrumentKey, chunk.from, chunk.to), sym);
      store.upsertMany(rows);
      inserted += rows.length;
      rows.forEach((r) => days.add(r.ts.slice(0, 10)));
      log('INFO', `${sym} ${chunk.from}..${chunk.to}: ${rows.length} candles`);
    } catch (err) {
      errors++;
      log('ERROR', `${sym} ${chunk.from}..${chunk.to}: ${err.message}`);
    }
    await sleep(REQUEST_GAP_MS);
  }
  return { from, to, inserted, days: days.size, errors };
}

module.exports = { fetchIntradayToday, INSTRUMENT_KEYS, monthChunks, parseUpstoxCandles, syncUpstox };
