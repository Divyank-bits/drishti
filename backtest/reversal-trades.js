/**
 * @file reversal-trades.js
 * @description Phase 11: simulates reversal-confluence signals as actual SMM trades
 *              reusing Phase 7's simulateExit and computeR, plus a CONTROL group of
 *              sub-threshold (< 45) bars that still pass the R:R > 3 gate.
 *
 *              In-sample only, with full purge at the IS/OOS boundary so no trade
 *              can read or exit on out-of-sample prices.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const config = require('../config');
const { buildFeatures } = require('../analysis/features');
const { REVERSAL_MODEL_VERSION } = require('../analysis/reversal-confluence');
const { TF_CONFIG, buildTideGetter, scoreBarFull, SIGNAL_THRESHOLD } = require('../analysis/reversal-runner');
const { simulateExit, computeR } = require('./swing-backtester');

/**
 * Returns true if the last candle's date is strictly more than `maxAgeDays`
 * calendar days older than `refDate`.
 *
 * @param {Array}  daily
 * @param {string} [refDate] — 'YYYY-MM-DD' (default today UTC)
 * @param {number} [maxAgeDays] — default 10
 * @returns {boolean}
 */
function isStale(daily, refDate = new Date().toISOString().slice(0, 10), maxAgeDays = 10) {
  if (!daily || daily.length === 0) return false;
  const lastDate = daily[daily.length - 1].date;
  const diffDays = (new Date(refDate + 'T00:00:00Z') - new Date(lastDate + 'T00:00:00Z')) / 86400000;
  return diffDays > maxAgeDays;
}

/**
 * Simulate SIGNAL (score >= 45) and CONTROL (score < 45) reversal trades on a
 * single symbol's daily candle array (in-sample only, with OOS purge).
 *
 * @param {Array}  daily
 * @param {object} [opts]
 * @param {string} [opts.symbol]      — symbol name (default 'UNKNOWN')
 * @param {function} [opts.getTide]   — optional Tide override (for synthetic tests)
 * @param {boolean} [opts.writeNdjson] — if true, write NDJSON file
 * @param {string} [opts.outDir]      — optional output directory for NDJSON
 * @returns {object}
 */
function simulateReversalTrades(daily, opts = {}) {
  const symbol = opts.symbol || 'UNKNOWN';
  const cfg    = TF_CONFIG.weekly;

  if (!daily || daily.length < cfg.warmup + 2) {
    return {
      symbol,
      totalRows:     daily ? daily.length : 0,
      firstDate:     daily && daily.length ? daily[0].date : null,
      lastDate:      daily && daily.length ? daily[daily.length - 1].date : null,
      splitDate:     null,
      barsEvaluated: 0,
      signals:       0,
      rrGateRemoved: 0,
      purged:        0,
      signalTrades:  [],
      controlTrades: [],
    };
  }

  const features = buildFeatures(daily);
  const getTide  = opts.getTide || buildTideGetter(daily, cfg);
  const ctx      = { candles: daily, features, getTide, cfg };

  const oosCount  = Math.floor(daily.length * config.SWING_BT_OOS_FRACTION);
  const oosStart  = daily.length - oosCount;
  const splitDate = daily[oosStart] ? daily[oosStart].date : '9999-12-31';
  const maxHold   = config.SWING_BT_MAX_HOLD_DAYS;

  // Start at first IS bar where Tide is not null (same as backtestSeries)
  let tideStartBar = cfg.warmup;
  while (tideStartBar < oosStart && getTide(daily[tideStartBar]) === null) tideStartBar++;

  const dateToIndex = new Map();
  for (let k = 0; k < daily.length; k++) dateToIndex.set(daily[k].date, k);

  const openSignal  = { LONG: -1, SHORT: -1 };
  const openControl = { LONG: -1, SHORT: -1 };

  const signalTrades  = [];
  const controlTrades = [];

  let signals       = 0;
  let rrGateRemoved = 0;
  let purged        = 0;

  function tryEnter(group, i, direction, sideObj, openTracker, counters) {
    // One open trade per symbol and direction
    if (openTracker[direction] > i) return null;

    if (counters) counters.onAttempt();

    const entryBar = i + 1;
    if (entryBar >= oosStart) {
      if (counters) counters.onPurged();
      return null;
    }

    // Purge: exclude any IS signal whose latest possible exit reaches the split bar
    if (entryBar + maxHold >= oosStart) {
      if (counters) counters.onPurged();
      return null;
    }

    const entryCandle = daily[entryBar];
    const entryPrice  = entryCandle.open;
    const stopLoss    = sideObj.sl;

    // Skip if entry gaps beyond stop
    if (direction === 'LONG'  && entryPrice <= stopLoss) return null;
    if (direction === 'SHORT' && entryPrice >= stopLoss) return null;

    // Skip if target is null
    if (sideObj.target === null || sideObj.target === undefined) return null;

    // R:R gate at real entry price: must be strictly greater than SWING_MIN_RR
    const realRR = Math.abs(sideObj.target - entryPrice) / Math.abs(entryPrice - stopLoss);
    if (realRR <= config.SWING_MIN_RR) {
      if (counters) counters.onGateRemoved();
      return null;
    }

    const trade = { symbol, direction, stopLoss, target: sideObj.target };
    const exit  = simulateExit(trade, daily, entryBar, 'TARGET_SL', features);

    const exitBarIndex = dateToIndex.has(exit.exitDate)
      ? dateToIndex.get(exit.exitDate)
      : daily.findIndex(c => c.date === exit.exitDate);
    const holdDays = Math.max(0, exitBarIndex - entryBar);
    const resultR  = computeR(entryPrice, stopLoss, exit.exitPrice, direction);

    openTracker[direction] = exitBarIndex;

    return {
      group,
      symbol,
      direction,
      score:        sideObj.score,
      grade:        sideObj.grade,
      firedSigs:    sideObj.signals.filter(s => s.fired).map(s => s.id),
      signalDate:   daily[i].date,
      entryDate:    entryCandle.date,
      entryPrice,
      stopLoss,
      target:       sideObj.target,
      realRR,
      exitDate:     exit.exitDate,
      exitPrice:    exit.exitPrice,
      exitReason:   exit.exitReason,
      holdDays,
      resultR,
      modelVersion: REVERSAL_MODEL_VERSION,
    };
  }

  for (let i = tideStartBar; i < oosStart; i++) {
    const full = scoreBarFull(ctx, i);

    const bullFired = full.bullScore >= SIGNAL_THRESHOLD;
    const bearFired = full.bearScore >= SIGNAL_THRESHOLD;

    // SIGNAL group (matches scoreBar selection: dominant side >= SIGNAL_THRESHOLD)
    if (bullFired || bearFired) {
      const direction = full.bullScore >= full.bearScore ? 'LONG' : 'SHORT';
      const sideObj   = direction === 'LONG' ? full.bull : full.bear;
      const trade = tryEnter('SIGNAL', i, direction, sideObj, openSignal, {
        onAttempt:     () => { signals++; },
        onPurged:      () => { purged++; },
        onGateRemoved: () => { rrGateRemoved++; },
      });
      if (trade) signalTrades.push(trade);
    }

    // CONTROL group: every IS bar where side's score < SIGNAL_THRESHOLD
    if (full.bull.score < SIGNAL_THRESHOLD) {
      const cLong = tryEnter('CONTROL', i, 'LONG', full.bull, openControl, null);
      if (cLong) controlTrades.push(cLong);
    }
    if (full.bear.score < SIGNAL_THRESHOLD) {
      const cShort = tryEnter('CONTROL', i, 'SHORT', full.bear, openControl, null);
      if (cShort) controlTrades.push(cShort);
    }
  }

  if (opts.writeNdjson) {
    writeTradesNdjson([...signalTrades, ...controlTrades], opts.outDir);
  }

  return {
    symbol,
    totalRows:     daily.length,
    firstDate:     daily[0].date,
    lastDate:      daily[daily.length - 1].date,
    splitDate,
    barsEvaluated: Math.max(0, oosStart - tideStartBar),
    signals,
    rrGateRemoved,
    purged,
    signalTrades,
    controlTrades,
  };
}

/**
 * Write trade records (SIGNAL and CONTROL) to backtest-results/YYYY-MM-DD-reversal-trades.ndjson.
 *
 * @param {Array}  trades
 * @param {string} [outDir]
 * @returns {string} file path written
 */
function writeTradesNdjson(trades, outDir = path.join(__dirname, '..', 'backtest-results')) {
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const dateStr = new Date().toISOString().slice(0, 10);
  const outFile = path.join(outDir, `${dateStr}-reversal-trades.ndjson`);
  const lines   = trades.map(t => JSON.stringify(t)).join('\n');
  fs.writeFileSync(outFile, lines + (lines ? '\n' : ''), 'utf8');
  return outFile;
}

module.exports = { simulateReversalTrades, writeTradesNdjson, isStale };
