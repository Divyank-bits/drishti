/**
 * @file orb-backtest.js
 * @description Phase 12 CLI: NIFTY Opening Range Breakout backtest over stored 1-minute
 *              candles (intraday_candles). Prints per-setup and combined statistics.
 *
 * Usage:
 *   node orb-backtest.js                                   # all setups, all stored data
 *   node orb-backtest.js --setups A,C --from 2023-01-01 --to 2024-12-31
 *   node orb-backtest.js --cost 4                          # round-trip cost in points
 *   node orb-backtest.js --json backtest-results/orb.json  # also write trades + days + report
 */

'use strict';

require('dotenv').config();

const fs     = require('fs');
const path   = require('path');
const config = require('./config');
const { getStore }               = require('./data/intraday-candles');
const { runBacktest }            = require('./backtest/orb-backtester');
const { buildReport, printReport } = require('./backtest/orb-report');
const { SETUP_IDS }              = require('./strategies/orb/orb-setups');

const argv = process.argv.slice(2);
const getArg = (flag) => { const i = argv.indexOf(flag); return i !== -1 ? argv[i + 1] : null; };

const symbol = (getArg('--symbol') || 'NIFTY').toUpperCase();
const setups = (getArg('--setups') || SETUP_IDS.join(',')).split(',').map((s) => s.trim().toUpperCase());
const from   = getArg('--from') || '1900-01-01';
const to     = getArg('--to')   || '2999-12-31';
const costArg = getArg('--cost');
const costPoints = costArg !== null ? Number(costArg) : config.ORB_COST_POINTS;
const jsonOut = getArg('--json');

const bad = setups.filter((s) => !SETUP_IDS.includes(s));
if (bad.length || !Number.isFinite(costPoints)) {
  console.error(`Invalid --setups (${bad.join(',')}) or --cost. Setups: ${SETUP_IDS.join(', ')}`);
  process.exit(1);
}

const candles = getStore().getRange(symbol, from, to);
if (candles.length === 0) {
  console.error(`\nNo intraday candles for ${symbol} in ${from}..${to}.`);
  console.error('Load data first:  node sync-intraday.js --upstox --symbol NIFTY');
  console.error('            or:  node sync-intraday.js --csv path/to/file.csv --symbol NIFTY\n');
  process.exit(1);
}

const result = runBacktest(candles, { setups, costPoints });
const report = buildReport(result, setups);
printReport(report, { costPoints });

if (jsonOut) {
  fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
  fs.writeFileSync(jsonOut, JSON.stringify({ symbol, setups, costPoints, report, ...result }, null, 2));
  console.log(`  Wrote ${result.trades.length} trades and ${result.days.length} day records to ${jsonOut}\n`);
}
