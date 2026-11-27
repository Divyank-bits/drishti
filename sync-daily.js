/**
 * @file sync-daily.js
 * @description CLI to download and store NSE equity + index daily candles.
 *              Uses NSE CM Bhavcopy (free, no API key needed).
 *              For indices (NIFTY, BANKNIFTY): uses NSE ind_close_all CSV.
 *              For equities (RELIANCE, HDFCBANK, etc.): uses NSE CM bhavcopy ZIP.
 *
 * Usage:
 *   node sync-daily.js --symbols NIFTY,RELIANCE,HDFCBANK,ASIANPAINT
 *   node sync-daily.js --symbols NIFTY,RELIANCE --from 2021-01-01
 *   node sync-daily.js --symbols NIFTY,RELIANCE --from 2021-01-01 --to 2024-12-31
 *
 * Subsequent runs are incremental — already-stored dates are skipped automatically.
 */

'use strict';

require('dotenv').config();

const { syncSymbols } = require('./data/cm-bhavcopy');
const { db }          = require('./data/db');

// ── Arg parsing ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function getArg(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : null;
}

const symbolsArg = getArg('--symbols');
if (!symbolsArg) {
  console.error([
    '',
    'Usage: node sync-daily.js --symbols NIFTY,RELIANCE,HDFCBANK,ASIANPAINT',
    '       node sync-daily.js --symbols NIFTY,RELIANCE --from 2021-01-01',
    '       node sync-daily.js --symbols NIFTY,RELIANCE --from 2021-01-01 --to 2024-12-31',
    '',
    'Supported index symbols : NIFTY, BANKNIFTY, FINNIFTY, NIFTYIT, MIDCAP',
    'Equity symbols          : any valid NSE symbol (RELIANCE, HDFCBANK, ASIANPAINT, TCS, ...)',
    '',
  ].join('\n'));
  process.exit(1);
}

const symbols = symbolsArg.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const toArg   = getArg('--to')   || new Date().toISOString().slice(0, 10);
const fromArg = getArg('--from') || null;

// ── Determine from-date ───────────────────────────────────────────────────────
// If --from not given: use the day after the last stored row for each symbol,
// defaulting to 5 years ago if no data exists yet.

const FIVE_YEARS_AGO = (() => {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 5);
  return d.toISOString().slice(0, 10);
})();

function lastStoredDate(symbol) {
  const row = db.prepare(
    'SELECT date FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 1'
  ).get(symbol);
  if (!row) return null;
  const d = new Date(row.date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function computeFrom() {
  if (fromArg) return fromArg;
  // Earliest of "next day after last row" across all symbols
  let earliest = toArg;
  for (const sym of symbols) {
    const next = lastStoredDate(sym) || FIVE_YEARS_AGO;
    if (next < earliest) earliest = next;
  }
  return earliest;
}

// ── Run ───────────────────────────────────────────────────────────────────────

(async () => {
  const from = computeFrom();

  console.log('\nDrishti Daily Candle Sync  (NSE CM Bhavcopy — free, no API key)');
  console.log('─'.repeat(60));
  console.log(`  Symbols : ${symbols.join(', ')}`);
  console.log(`  From    : ${from}`);
  console.log(`  To      : ${toArg}`);
  console.log('─'.repeat(60) + '\n');

  if (from > toArg) {
    console.log('All symbols already up to date.\n');
    process.exit(0);
  }

  const { synced, skipped, errors } = await syncSymbols(symbols, from, toArg, { concurrency: 2 });

  console.log('\n' + '─'.repeat(60));
  console.log(`  Days with data  : ${synced}`);
  console.log(`  Days skipped    : ${skipped}  (holidays / future dates)`);
  console.log(`  Errors          : ${errors}`);
  console.log('─'.repeat(60) + '\n');

  // Show row counts per symbol
  console.log('Rows in daily_candles:');
  for (const sym of symbols) {
    const row = db.prepare('SELECT COUNT(*) AS n FROM daily_candles WHERE symbol = ?').get(sym);
    console.log(`  ${sym.padEnd(14)} ${row.n} rows`);
  }
  console.log('');
})().catch(err => {
  console.error(`\nFatal: ${err.message}`);
  process.exit(1);
});
