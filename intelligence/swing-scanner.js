/**
 * @file swing-scanner.js
 * @description Phase 8 / 8.1: runs all swing setups against latest daily candles.
 *              Returns TRIGGERED signals sorted by tier then RR, with backtest evidence attached.
 *              Also exports explain() for /smm why full-checklist read-out.
 */
'use strict';

const config    = require('../config');
const eventBus  = require('../core/event-bus');
const EVENTS    = require('../core/events');
const { readDailyCandles, readSetupStats } = require('../data/db');
const { buildFeatures }    = require('../analysis/features');
const { hatDetail }        = require('../strategies/swing/base.swing-setup');
const { getAll: getAllSetups } = require('../strategies/swing/registry');
const { computeSize, tierFor } = require('../core/risk');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [SwingScanner] [${level}] ${msg}`);
}

const TIER_ORDER = { VALIDATED: 0, UNPROVEN: 1, NEGATIVE: 2 };

/**
 * Run all swing setups on the most recent bar of each symbol.
 *
 * @param {string[]} [symbols]            - defaults to config.SWING_UNIVERSE
 * @param {string[]} [setupIds]           - defaults to all registered setups
 * @param {{ includeNegative?: boolean }} [opts]
 * @returns {{ signals, hiddenCount, asOf, staleSymbols, scannedAt }}
 */
function scan(symbols, setupIds, opts = {}) {
  const includeNegative = opts.includeNegative ?? false;
  const symList  = symbols  || config.SWING_UNIVERSE;
  const setups   = getAllSetups().filter(s =>
    !setupIds || setupIds.length === 0 || setupIds.includes(s.id)
  );

  const today   = new Date().toISOString().slice(0, 10);
  const fromDate = (() => {
    const d = new Date();
    d.setFullYear(d.getFullYear() - config.SWING_HISTORY_YEARS);
    return d.toISOString().slice(0, 10);
  })();

  const fourDaysAgo = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 4);
    return d.toISOString().slice(0, 10);
  })();

  eventBus.emit(EVENTS.SWING_SCAN_STARTED, { symbols: symList, setups: setups.map(s => s.id) });

  const allSignals   = [];
  const staleSymbols = [];
  let   latestDate   = null;

  for (const symbol of symList) {
    const daily = readDailyCandles(symbol, fromDate, today);
    if (daily.length < 30) {
      log('WARN', `${symbol}: insufficient data (${daily.length} bars) — skipping`);
      continue;
    }

    const lastDate = daily[daily.length - 1].date;
    if (!latestDate || lastDate > latestDate) latestDate = lastDate;
    if (lastDate < fourDaysAgo) staleSymbols.push(symbol);

    const features = buildFeatures(daily);
    const i        = daily.length - 1;

    for (const setup of setups) {
      for (const direction of ['LONG', 'SHORT']) {
        try {
          const result = setup.evaluate({ daily, features, i, direction });
          if (result.state !== 'TRIGGERED') continue;

          const stats = readSetupStats(setup.id, direction, config.SWING_BT_EXIT_MODE);
          const tier  = tierFor(stats);
          const size  = computeSize(daily[i].close, result.stopLoss, direction);

          const signal = {
            symbol,
            setupId:    setup.id,
            setupName:  setup.name,
            direction,
            subtype:    result.subtype || null,
            entry:      daily[i].close,
            stopLoss:   result.stopLoss,
            target:     result.target,
            riskReward: result.riskReward,
            asOf:       result.asOf,
            size,
            stats,
            tier,
          };

          allSignals.push(signal);
          eventBus.emit(EVENTS.SWING_SIGNAL_TRIGGERED, signal);
        } catch (err) {
          log('WARN', `${symbol}/${setup.id}/${direction}: ${err.message}`);
        }
      }
    }
  }

  // Sort: VALIDATED first, then UNPROVEN, then NEGATIVE; within tier sort by RR desc
  allSignals.sort((a, b) => {
    const tDiff = (TIER_ORDER[a.tier] || 1) - (TIER_ORDER[b.tier] || 1);
    if (tDiff !== 0) return tDiff;
    return (b.riskReward || 0) - (a.riskReward || 0);
  });

  let signals = allSignals;
  let hiddenCount = 0;

  if (config.SWING_ALERT_HIDE_NEGATIVE && !includeNegative) {
    const visible = allSignals.filter(s => s.tier !== 'NEGATIVE');
    hiddenCount   = allSignals.length - visible.length;
    signals       = visible;
  }

  const asOf = latestDate || today;
  log('INFO', `Scan complete — ${signals.length} signal(s) (${hiddenCount} hidden) across ${symList.length} symbol(s)`);
  eventBus.emit(EVENTS.SWING_SCAN_COMPLETED, { signals, count: signals.length, symbols: symList.length, hiddenCount });

  return { signals, hiddenCount, asOf, staleSymbols, scannedAt: new Date().toISOString() };
}

/**
 * Run all setups × both directions on a single symbol, returning ALL states.
 * Used by /smm why to generate the full checklist read-out.
 * Does NOT emit signal events, does NOT write to the journal.
 *
 * @param {string}   symbol
 * @param {string[]} [setupIds] - defaults to all setups
 * @returns {{ symbol, asOf, close, hatDetail: object, results: Array } | null}
 */
function explain(symbol, setupIds) {
  const setups   = getAllSetups().filter(s =>
    !setupIds || setupIds.length === 0 || setupIds.includes(s.id)
  );

  const today    = new Date().toISOString().slice(0, 10);
  const fromDate = (() => {
    const d = new Date();
    d.setFullYear(d.getFullYear() - config.SWING_HISTORY_YEARS);
    return d.toISOString().slice(0, 10);
  })();

  const daily = readDailyCandles(symbol, fromDate, today);
  if (daily.length < 30) return null;

  const features = buildFeatures(daily);
  const i        = daily.length - 1;
  const bar      = daily[i];
  const hat      = hatDetail(daily, features, i);

  const results = [];
  for (const setup of setups) {
    for (const direction of ['LONG', 'SHORT']) {
      try {
        const result = setup.evaluate({ daily, features, i, direction });
        const stats  = readSetupStats(setup.id, direction, config.SWING_BT_EXIT_MODE);
        const tier   = tierFor(stats);
        results.push({ ...result, stats, tier });
      } catch (err) {
        log('WARN', `explain ${symbol}/${setup.id}/${direction}: ${err.message}`);
      }
    }
  }

  return {
    symbol,
    asOf:    bar.date,
    close:   bar.close,
    hat,
    results,
  };
}

module.exports = { scan, explain };
