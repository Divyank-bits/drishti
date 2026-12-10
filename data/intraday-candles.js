/**
 * @file intraday-candles.js
 * @description Phase 12: 1-minute intraday candle store (SQLite `intraday_candles`) and
 *              CSV importer. Timestamps are stored as IST candle-open labels
 *              'YYYY-MM-DD HH:MM' and only the regular session 09:15–15:29 is kept.
 *              Upstox fetching lives in upstox-history.js and writes through this store.
 */

'use strict';

const fs       = require('fs');
const readline = require('readline');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [IntradayCandles] [${level}] ${msg}`);
}

const SESSION_FIRST = '09:15';
const SESSION_LAST  = '15:29';
const IST_OFFSET_MIN = 330;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS intraday_candles (
    symbol  TEXT NOT NULL,
    ts      TEXT NOT NULL,          -- 'YYYY-MM-DD HH:MM' IST, candle open time, 1-minute
    open    REAL NOT NULL,
    high    REAL NOT NULL,
    low     REAL NOT NULL,
    close   REAL NOT NULL,
    volume  REAL NOT NULL DEFAULT 0,
    source  TEXT NOT NULL,
    PRIMARY KEY (symbol, ts)
  );
`;

// ── Store ──────────────────────────────────────────────────────────────────

/**
 * Creates the table if missing and returns store functions bound to `db`.
 * @param {import('better-sqlite3').Database} db
 */
function createStore(db) {
  db.exec(SCHEMA);

  const upsert = db.prepare(`
    INSERT INTO intraday_candles (symbol, ts, open, high, low, close, volume, source)
    VALUES (@symbol, @ts, @open, @high, @low, @close, @volume, @source)
    ON CONFLICT(symbol, ts) DO UPDATE SET
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume, source = excluded.source
  `);
  const selectRange = db.prepare(`
    SELECT ts, open, high, low, close, volume FROM intraday_candles
    WHERE symbol = ? AND ts >= ? AND ts <= ?
    ORDER BY ts ASC
  `);
  const selectLast = db.prepare(
    'SELECT ts FROM intraday_candles WHERE symbol = ? ORDER BY ts DESC LIMIT 1'
  );
  const selectDayCounts = db.prepare(`
    SELECT substr(ts, 1, 10) AS date, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
    FROM intraday_candles WHERE symbol = ?
    GROUP BY substr(ts, 1, 10) ORDER BY date ASC
  `);

  const selectSymbols = db.prepare(`
    SELECT symbol, COUNT(*) AS candles, MIN(ts) AS first, MAX(ts) AS last
    FROM intraday_candles GROUP BY symbol ORDER BY symbol
  `);

  const upsertMany = db.transaction((rows) => {
    for (const r of rows) upsert.run(r);
  });

  return {
    upsertMany,

    /** Candles for dates [from, to] inclusive, oldest first. */
    getRange(symbol, from, to) {
      return selectRange.all(symbol, `${from} 00:00`, `${to} 23:59`);
    },

    /** Last stored trading date for a symbol, or null. */
    lastDate(symbol) {
      const row = selectLast.get(symbol);
      return row ? row.ts.slice(0, 10) : null;
    },

    /** Stored symbols: [{ symbol, candles, first, last }]. */
    symbols() {
      return selectSymbols.all();
    },

    /** Per-day candle counts: [{ date, n, first, last }]. */
    dayCounts(symbol) {
      return selectDayCounts.all(symbol);
    },
  };
}

let defaultStore = null;
/** Store on the main drishti.db, opened on first use. */
function getStore() {
  if (!defaultStore) defaultStore = createStore(require('./db').db);
  return defaultStore;
}

// ── Timestamp parsing ──────────────────────────────────────────────────────

const pad = (n) => String(n).padStart(2, '0');

/** Shifts an IST 'YYYY-MM-DD HH:MM' label by `deltaMin` minutes. */
function shiftTs(ts, deltaMin) {
  const d = new Date(`${ts.slice(0, 10)}T${ts.slice(11)}:00Z`);
  d.setUTCMinutes(d.getUTCMinutes() + deltaMin);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function parseDatePart(s) {
  let m;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/))) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/)))             return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/))) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`; // day first (Indian)
  return null;
}

function parseTimePart(s) {
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  return m ? `${pad(m[1])}:${m[2]}` : null;
}

/**
 * Parses a CSV date (+ optional separate time) into an IST 'YYYY-MM-DD HH:MM' label.
 * Values carrying a UTC offset ('Z', '+05:30', '+0000') are converted to IST;
 * values without one are taken as IST.
 * @returns {string|null}
 */
function parseTimestamp(dateStr, timeStr) {
  const raw = (timeStr ? `${dateStr.trim()} ${timeStr.trim()}` : dateStr.trim()).replace(/^"|"$/g, '');

  const off = raw.match(/^(.+?)(Z|[+-]\d{2}:?\d{2})$/);
  if (off && /[T ]\d{1,2}:\d{2}/.test(off[1])) {
    const ms = Date.parse(raw.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (Number.isNaN(ms)) return null;
    const d = new Date(ms + IST_OFFSET_MIN * 60000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }

  const [datePart, timePart] = raw.split(/[T ]/);
  const date = datePart && parseDatePart(datePart);
  const time = timePart && parseTimePart(timePart);
  return date && time ? `${date} ${time}` : null;
}

function inSession(ts) {
  const t = ts.slice(11);
  return t >= SESSION_FIRST && t <= SESSION_LAST;
}

// ── CSV import ─────────────────────────────────────────────────────────────

/**
 * Maps a CSV header line to column indexes. Accepts a combined date-time column
 * (date | datetime | timestamp) or separate date + time columns.
 * @returns {{ date:number, time:number, open:number, high:number, low:number, close:number, volume:number }}
 */
function mapHeader(headerLine) {
  const cols = headerLine.split(',').map((c) => c.trim().replace(/^"|"$/g, '').toLowerCase());
  const find = (...names) => cols.findIndex((c) => names.includes(c));
  const idx = {
    date:   find('date', 'datetime', 'timestamp', 'date_time'),
    time:   find('time'),
    open:   find('open', 'o'),
    high:   find('high', 'h'),
    low:    find('low', 'l'),
    close:  find('close', 'c'),
    volume: find('volume', 'vol', 'v'),
  };
  if (idx.date === -1 && idx.time !== -1) { idx.date = idx.time; idx.time = -1; }
  const missing = ['date', 'open', 'high', 'low', 'close'].filter((k) => idx[k] === -1);
  if (missing.length) {
    throw new Error(
      `CSV header missing column(s): ${missing.join(', ')}. ` +
      `Expected date|datetime|timestamp [+ time], open, high, low, close [, volume]. Got: ${cols.join(', ')}`
    );
  }
  return idx;
}

/**
 * Parses one CSV data line into a candle row, or null if unparseable / not OHLC-consistent.
 */
function parseCsvLine(line, idx, symbol, source) {
  const f = line.split(',');
  const ts = parseTimestamp(f[idx.date] || '', idx.time !== -1 ? (f[idx.time] || '') : null);
  if (!ts) return null;
  const open = Number(f[idx.open]), high = Number(f[idx.high]);
  const low  = Number(f[idx.low]),  close = Number(f[idx.close]);
  const volume = idx.volume !== -1 ? Number(f[idx.volume]) || 0 : 0;
  if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) return null;
  if (high < Math.max(open, close) || low > Math.min(open, close)) return null;
  return { symbol, ts, open, high, low, close, volume, source };
}

/**
 * Detects candle labelling from the first trading days of a parsed sample.
 * Some vendors label a 1m candle by its CLOSE time (first candle 09:16, last 15:30).
 * Returns -1 when the sample is close-labelled (shift every ts back a minute), else 0.
 * @param {string[]} timestamps — parsed ts labels, any order
 */
function detectLabelShift(timestamps) {
  const firstByDay = new Map();
  for (const ts of timestamps) {
    const d = ts.slice(0, 10);
    if (!firstByDay.has(d) || ts < firstByDay.get(d)) firstByDay.set(d, ts);
  }
  let at0915 = 0, at0916 = 0;
  for (const ts of firstByDay.values()) {
    const t = ts.slice(11);
    if (t === '09:15') at0915++;
    else if (t === '09:16') at0916++;
  }
  return at0916 > at0915 ? -1 : 0;
}

/**
 * Streams a 1-minute OHLC CSV into intraday_candles.
 * @param {string} filePath
 * @param {object} opts
 * @param {string} opts.symbol
 * @param {string} [opts.source='CSV']
 * @param {object} [opts.store] — defaults to the drishti.db store
 * @returns {Promise<{ inserted:number, outOfSession:number, bad:number, shiftMin:number, days:number }>}
 */
async function importCsv(filePath, { symbol, source = 'CSV', store = getStore() }) {
  if (!fs.existsSync(filePath)) throw new Error(`CSV not found: ${filePath}`);

  // Pass 1: header + sample for label detection
  const sample = [];
  let idx = null;
  {
    const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      if (!idx) { idx = mapHeader(line); continue; }
      const row = parseCsvLine(line, idx, symbol, source);
      if (row) sample.push(row.ts);
      if (sample.length >= 4000) break;
    }
    rl.close();
  }
  if (!idx) throw new Error(`CSV is empty: ${filePath}`);
  const shiftMin = detectLabelShift(sample);
  if (shiftMin !== 0) {
    log('WARN', 'CSV candles look close-labelled (first candle 09:16) — shifting all timestamps back 1 minute');
  }

  // Pass 2: stream, normalise, batch-insert
  let inserted = 0, outOfSession = 0, bad = 0, header = true;
  const days = new Set();
  let batch = [];
  const flush = () => { if (batch.length) { store.upsertMany(batch); inserted += batch.length; batch = []; } };

  const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (header) { header = false; continue; }
    const row = parseCsvLine(line, idx, symbol, source);
    if (!row) { bad++; continue; }
    if (shiftMin) row.ts = shiftTs(row.ts, shiftMin);
    if (!inSession(row.ts)) { outOfSession++; continue; }
    days.add(row.ts.slice(0, 10));
    batch.push(row);
    if (batch.length >= 5000) flush();
  }
  flush();

  log('INFO', `${symbol}: imported ${inserted} candles over ${days.size} days from ${filePath} ` +
              `(${outOfSession} out-of-session, ${bad} unparseable/invalid rows skipped)`);
  return { inserted, outOfSession, bad, shiftMin, days: days.size };
}

module.exports = {
  SCHEMA,
  SESSION_FIRST,
  SESSION_LAST,
  createStore,
  getStore,
  parseTimestamp,
  shiftTs,
  inSession,
  mapHeader,
  parseCsvLine,
  detectLabelShift,
  importCsv,
};
