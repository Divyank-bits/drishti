/**
 * @file sync-intraday.js
 * @description Phase 12 CLI: loads 1-minute candles into intraday_candles, from a CSV file
 *              or the Upstox historical API, and reports per-symbol coverage.
 *
 * Usage:
 *   node sync-intraday.js --upstox --symbol NIFTY                       # incremental (from last stored day)
 *   node sync-intraday.js --upstox --symbol NIFTY --from 2022-01-01 --to 2026-12-09
 *   node sync-intraday.js --csv ~/Downloads/NIFTY_50_minute.csv --symbol NIFTY
 *   node sync-intraday.js --coverage --symbol NIFTY
 */

'use strict';

require('dotenv').config();

const { importCsv, getStore } = require('./data/intraday-candles');
const { syncUpstox }          = require('./data/upstox-history');

const argv = process.argv.slice(2);
const getArg = (flag) => { const i = argv.indexOf(flag); return i !== -1 ? argv[i + 1] : null; };
const hasFlag = (flag) => argv.includes(flag);

const symbol = (getArg('--symbol') || 'NIFTY').toUpperCase();
const csv    = getArg('--csv');

function printCoverage() {
  const days = getStore().dayCounts(symbol);
  if (days.length === 0) {
    console.log(`\n${symbol}: no intraday candles stored.\n`);
    return;
  }
  const full    = days.filter((d) => d.n >= 375).length;
  const partial = days.filter((d) => d.n < 375);
  console.log(`\n${symbol} intraday coverage`);
  console.log('─'.repeat(50));
  console.log(`  Days      : ${days.length}  (${days[0].date} → ${days[days.length - 1].date})`);
  console.log(`  Full days : ${full}  (375 candles, 09:15–15:29)`);
  console.log(`  Partial   : ${partial.length}`);
  for (const d of partial.slice(-10)) {
    console.log(`    ${d.date}  ${String(d.n).padStart(3)} candles  ${d.first.slice(11)}–${d.last.slice(11)}`);
  }
  if (partial.length > 10) console.log(`    … ${partial.length - 10} more`);
  console.log('');
}

(async () => {
  if (csv) {
    await importCsv(csv, { symbol, source: getArg('--source') || 'CSV' });
    printCoverage();
  } else if (hasFlag('--upstox')) {
    const r = await syncUpstox(symbol, { from: getArg('--from'), to: getArg('--to') });
    console.log(`\nUpstox sync ${symbol} ${r.from} → ${r.to}: ${r.inserted} candles, ${r.days} days, ${r.errors} failed months`);
    printCoverage();
    if (r.errors) process.exitCode = 1;
  } else if (hasFlag('--coverage')) {
    printCoverage();
  } else {
    console.error([
      '',
      'Usage: node sync-intraday.js --upstox --symbol NIFTY [--from YYYY-MM-DD] [--to YYYY-MM-DD]',
      '       node sync-intraday.js --csv path/to/file.csv --symbol NIFTY [--source KAGGLE]',
      '       node sync-intraday.js --coverage --symbol NIFTY',
      '',
      'CSV needs a header with date|datetime|timestamp [+ time], open, high, low, close [, volume].',
      'Upstox symbols: NIFTY, BANKNIFTY, FINNIFTY (1m history from 2022-01-01).',
      '',
    ].join('\n'));
    process.exit(1);
  }
})().catch((err) => {
  console.error(`\nFatal: ${err.message}`);
  process.exit(1);
});
