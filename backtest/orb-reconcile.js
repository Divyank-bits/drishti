/**
 * @file orb-reconcile.js
 * @description Phase 12: end-of-day check of the live paper runner. Compares
 *                1. live-built 1m candles with Upstox's official 1m candles, minute by minute
 *                2. the paper trades with a backtest (simulateDay) on the official candles,
 *                   using the same forward exit config and cost
 *              Pure — the runner supplies all inputs and stores the result.
 */

'use strict';

const { simulateDay } = require('./orb-backtester');
const { SETUP_IDS } = require('../strategies/orb/orb-setups');

const FIELDS = ['open', 'high', 'low', 'close'];
const round2 = (x) => Math.round(x * 100) / 100;

/**
 * @param {Array} live — live_candles rows for the day ({ ts, …, source: 'WS'|'REST' })
 * @param {Array} official — Upstox official candles for the day
 * @param {number} [tol=0.05]
 */
function compareCandles(live, official, tol = 0.05) {
  const liveBy = new Map(live.map((c) => [c.ts, c]));
  const offBy  = new Map(official.map((c) => [c.ts, c]));
  const missingLive = official.filter((c) => !liveBy.has(c.ts)).map((c) => c.ts);
  const extraLive   = live.filter((c) => !offBy.has(c.ts)).map((c) => c.ts);
  const mismatched = [];
  let maxAbsDiff = 0, matched = 0;
  for (const o of official) {
    const l = liveBy.get(o.ts);
    if (!l) continue;
    const d = Math.max(...FIELDS.map((k) => Math.abs(l[k] - o[k])));
    maxAbsDiff = Math.max(maxAbsDiff, d);
    if (d > tol) {
      mismatched.push({ ts: o.ts, diff: round2(d), source: l.source,
        live: FIELDS.map((k) => l[k]), official: FIELDS.map((k) => o[k]) });
    } else matched++;
  }
  return {
    officialMinutes: official.length,
    liveMinutes: live.length,
    wsMinutes: live.filter((c) => c.source === 'WS').length,
    restMinutes: live.filter((c) => c.source === 'REST').length,
    matched, missingLive, extraLive, mismatched,
    maxAbsDiff: round2(maxAbsDiff),
  };
}

const KEYS = ['direction', 'signalTs', 'entryTs', 'exitTs', 'exitReason'];

/** Per setup: does the paper trade agree with the backtest trade on the official candles? */
function compareTrades(paperBySetup, btBySetup, setups = SETUP_IDS, tol = 0.05) {
  return setups.map((setup) => {
    const p = paperBySetup[setup] || null;
    const b = btBySetup[setup] || null;
    if (!p && !b) return { setup, match: true, paper: null, backtest: null, diffs: [] };
    if (!p || !b) return { setup, match: false, paper: p, backtest: b, diffs: [p ? 'BACKTEST_HAS_NO_TRADE' : 'PAPER_HAS_NO_TRADE'] };
    const diffs = KEYS.filter((k) => p[k] !== b[k]);
    const entryDiff = round2(p.entryPrice - b.entryPrice);
    const exitDiff  = p.exitPrice !== null && b.exitPrice !== null ? round2(p.exitPrice - b.exitPrice) : null;
    if (Math.abs(entryDiff) > tol) diffs.push('entryPrice');
    if (exitDiff !== null && Math.abs(exitDiff) > tol) diffs.push('exitPrice');
    return {
      setup, match: diffs.length === 0, diffs, entryDiff, exitDiff,
      netDiff: p.netPts !== undefined && b.netPts !== undefined ? round2(p.netPts - b.netPts) : null,
      paper: p, backtest: b,
    };
  });
}

/**
 * @param {object} p
 * @param {string} p.date
 * @param {Array} p.live — live_candles rows
 * @param {Array} p.official — official candles
 * @param {Array} p.paperTrades — paper trades for the date
 * @param {number} p.costPoints
 * @param {function} [p.exitRule]
 * @param {string[]} [p.setups]
 */
function reconcileDay({ date, live, official, paperTrades, costPoints, exitRule = null, setups = SETUP_IDS }) {
  const candles = compareCandles(live, official);
  const btBySetup = {}, btDays = {};
  for (const id of setups) {
    const { day, trade } = simulateDay(date, official, id, { costPoints, exitRule });
    btDays[id] = day;
    if (trade) btBySetup[id] = trade;
  }
  const paperBySetup = Object.fromEntries(paperTrades.map((t) => [t.setup, t]));
  const trades = compareTrades(paperBySetup, btBySetup, setups);
  const ok = trades.every((t) => t.match) && candles.mismatched.length === 0 && candles.missingLive.length === 0;

  const lines = [
    `Candles: ${candles.matched}/${candles.officialMinutes} match official` +
      (candles.mismatched.length ? `, ${candles.mismatched.length} differ (max ${candles.maxAbsDiff} pts)` : '') +
      (candles.missingLive.length ? `, ${candles.missingLive.length} missing live` : '') +
      (candles.restMinutes ? `, ${candles.restMinutes} backfilled` : ''),
  ];
  for (const t of trades) {
    if (!t.paper && !t.backtest) { lines.push(`${t.setup}: no trade (both) ✓`); continue; }
    const fmt = (x) => (x ? `${x.direction} ${x.exitReason || 'OPEN'} ${x.netPts ?? '—'}` : 'none');
    lines.push(`${t.setup}: paper ${fmt(t.paper)} | backtest ${fmt(t.backtest)} ${t.match ? '✓' : `✗ (${t.diffs.join(', ')})`}`);
  }
  return { date, ok, candles, trades, backtestDays: btDays, summary: lines.join('\n') };
}

module.exports = { compareCandles, compareTrades, reconcileDay };
