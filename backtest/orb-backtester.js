/**
 * @file orb-backtester.js
 * @description Phase 12: replays stored 1-minute candles day by day through the ORB setup
 *              machines and simulates each signalled trade.
 *
 *   Entry : next candle's open after the signal candle.
 *   Stop  : a candle CLOSE beyond the opposite OR boundary → exit at the next candle's open.
 *   EOD   : open of the 15:29 candle (ORB_EOD_EXIT); if the day's data ends earlier,
 *           the last candle's close (exitReason 'EOD_DATA_END').
 *   P&L   : index points, gross and net of a round-trip cost; R = net points / initial risk,
 *           where risk = |entry − stop level|.
 *
 *   Optional exit rule (opts.exitRule, used by orb-optimize.js): a factory called once per trade
 *   with { date, setup, dir, entryPrice, stopLevel, risk } that returns an object with
 *     intrabar(c) → { price, reason } | null   resting order filled inside candle c (checked first)
 *     onClose(c)  → reason | null              close-based exit, filled at the next candle's open
 *   The OR stop and the 15:29 square-off always apply. Without a rule, behaviour is unchanged.
 *   Trade management lives in strategies/orb/orb-position.js (shared with the live paper engine).
 */

'use strict';

const config = require('../config');
const { createSetup, SETUP_IDS, toMin, candleMin } = require('../strategies/orb/orb-setups');
const { OrbPosition, TradeLifecycle, entryRisk } = require('../strategies/orb/orb-position');


/**
 * Groups candles (sorted by ts) into [{ date, candles }].
 */
function groupByDay(candles) {
  const days = [];
  let cur = null;
  for (const c of candles) {
    const date = c.ts.slice(0, 10);
    if (!cur || cur.date !== date) { cur = { date, candles: [] }; days.push(cur); }
    cur.candles.push(c);
  }
  return days;
}

/**
 * Runs one setup over one day's candles.
 * @param {string} date
 * @param {Array} candles — that day's 1m candles, ascending
 * @param {'A'|'B'|'C'} setupId
 * @param {object} [opts] — { costPoints, eodExit, setupOverrides, exitRule }
 * @returns {{ day: object, trade: object|null }}
 */
function simulateDay(date, candles, setupId, opts = {}) {
  const costPoints = opts.costPoints ?? config.ORB_COST_POINTS;
  const eodMin     = toMin(opts.eodExit || config.ORB_EOD_EXIT);
  const setup      = createSetup(setupId, opts.setupOverrides);
  const session    = candles.filter((c) => candleMin(c) <= eodMin);

  // 1. Feed candles to the setup until it signals
  let sig = null, sigIdx = -1;
  for (let i = 0; i < session.length && !sig; i++) {
    sig = setup.onCandle(session[i]);
    if (sig) sigIdx = i;
  }
  setup.end();
  const { signal, ...summary } = setup.summary();
  const day = { date, ...summary };
  if (!sig) return { day, trade: null };

  // 2. Fill at the next candle's open
  const entryIdx = sigIdx + 1;
  const fill = session[entryIdx];
  if (!fill || candleMin(fill) >= eodMin) {
    new TradeLifecycle().to('SKIPPED');
    return { day: { ...day, skipped: 'NO_FILL_CANDLE' }, trade: null };
  }
  if (entryRisk(sig, fill.open) <= 0) {
    new TradeLifecycle().to('SKIPPED');
    return { day: { ...day, skipped: 'ENTRY_BEYOND_STOP' }, trade: null };
  }
  const pos = new OrbPosition({
    date, setup: summary, signal: sig, entryTs: fill.ts, entryPrice: fill.open,
    costPoints, eodMin, exitRule: opts.exitRule,
  });

  // 3. Manage the position from the fill candle onward (shared with the live paper engine)
  for (let j = entryIdx; j < session.length && pos.isOpen; j++) {
    if (pos.onBarOpen(session[j].ts, session[j].open)) break;
    pos.onCandleClose(session[j]);
  }
  pos.endOfData(session[session.length - 1]);
  return { day, trade: pos.trade };
}

/**
 * Runs the selected setups over every day in `candles`.
 * @param {Array} candles — 1m candles, ascending by ts (any number of days)
 * @param {object} [opts] — { setups: ['A','B','C'], costPoints, eodExit, minSessionEnd, exitRule, setupOverrides: { A:{…} } }
 *   Days whose data ends before minSessionEnd (special / Muhurat sessions) are recorded as
 *   DATA_GAP / SHORT_SESSION and not traded.
 * @returns {{ days: Array, trades: Array }}
 */
function runBacktest(candles, opts = {}) {
  const setups = opts.setups || SETUP_IDS;
  const days = [];
  const trades = [];
  const minEnd = toMin(opts.minSessionEnd || config.ORB_MIN_SESSION_END);
  for (const { date, candles: dayCandles } of groupByDay(candles)) {
    if (candleMin(dayCandles[dayCandles.length - 1]) < minEnd) {
      for (const id of setups) days.push({ date, setup: id, state: 'DATA_GAP', reason: 'SHORT_SESSION' });
      continue;
    }
    for (const id of setups) {
      const { day, trade } = simulateDay(date, dayCandles, id, {
        costPoints:     opts.costPoints,
        eodExit:        opts.eodExit,
        exitRule:       opts.exitRule,
        setupOverrides: opts.setupOverrides && opts.setupOverrides[id],
      });
      days.push(day);
      if (trade) trades.push(trade);
    }
  }
  return { days, trades };
}

module.exports = { simulateDay, runBacktest, groupByDay, TradeLifecycle };
