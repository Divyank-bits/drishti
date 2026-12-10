/**
 * @file test-phase12.js
 * @description Phase 12 test suite — NIFTY Opening Range Breakout.
 *
 *   1. Setup A state machine (60-min first breakout)
 *   2. Setup B state machine (30-min retest)
 *   3. Setup C state machine (5-min reversal)
 *   4. Trade simulation (fills, stops, EOD, costs, R, data gaps)
 *   5. Intraday data layer (timestamp parsing, CSV import, Upstox parsing, month chunks)
 *   6. Report statistics
 *   7. ORB API result building (filters, cost, day detail, query validation)
 *   8. Exit-rule hook and research rules (orb-exit-rules.js)
 *   9. Live session minute builder (IST labels, session filter, gaps, partial bars)
 *  10. Live engine = backtest (OrbLiveEngine vs simulateDay)
 *  11. Paper runner on synthetic ticks (parity, idempotent journal, gap / restart recovery,
 *      stale feed, reconcile)
 *  12. Upstox feed decoding, paper API, Telegram text
 *
 * Uses an in-memory SQLite database — drishti.db is never touched.
 */

'use strict';

const fs       = require('fs');
const os       = require('os');
const path     = require('path');
const Database = require('better-sqlite3');

const { createSetup }                 = require('../strategies/orb/orb-setups');
const { simulateDay, runBacktest, TradeLifecycle } = require('../backtest/orb-backtester');
const { summarize }                   = require('../backtest/orb-report');
const {
  createStore, parseTimestamp, detectLabelShift, mapHeader, importCsv,
} = require('../data/intraday-candles');
const { parseUpstoxCandles, monthChunks } = require('../data/upstox-history');
const { buildBase, buildResults, buildDay, parseResultsQuery, BadRequest } = require('../api/orb-routes');
const exitRules = require('../backtest/orb-exit-rules');
const config    = require('../config');
const EVENTS    = require('../core/events');
const { SessionMinuteBuilder, labelToMs } = require('../data/session-minute-builder');
const { OrbLiveEngine } = require('../strategies/orb/orb-live-engine');
const { OrbPaperRunner, syntheticTicks } = require('../strategies/orb/orb-paper-runner');
const { createPaperStore } = require('../journal/orb-paper-store');
const { reconcileDay } = require('../backtest/orb-reconcile');
const OrbPaperExecutor = require('../execution/orb-paper-executor');
const { parseFeedMessage } = require('../data/sources/upstox-source');
const paperApi = require('../api/orb-paper-routes');
const { format: telegramText } = require('../notifications/telegram-notify');

let passed = 0;
let failed = 0;

function assert(cond, label) {
  if (cond) { console.log(`  ✓ ${label}`); passed++; }
  else      { console.error(`  ✗ FAIL: ${label}`); failed++; }
}

function assertThrows(fn, label) {
  try { fn(); assert(false, label); } catch (_) { assert(true, label); }
}

function section(title) { console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 60 - title.length))}`); }

// ── Fixture builder ─────────────────────────────────────────────────────────
// Builds one session (09:15–15:29). `bars` maps 'HH:MM' → close (number) or [o, h, l, c].
// Unlisted minutes are flat at the previous close, so price "stays where it last closed".
const pad = (n) => String(n).padStart(2, '0');

function makeDay(date, bars = {}, { start = 10000, omit = [], lastTime = '15:29' } = {}) {
  const out = [];
  let prev = start;
  for (let m = 9 * 60 + 15; m <= 15 * 60 + 29; m++) {
    const t = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    if (t > lastTime) break;
    const b = bars[t];
    let o, h, l, c;
    if (Array.isArray(b))          [o, h, l, c] = b;
    else if (typeof b === 'number') { o = prev; c = b; h = Math.max(o, c); l = Math.min(o, c); }
    else                            { o = h = l = c = prev; }
    prev = c;
    if (omit.includes(t)) continue;
    out.push({ ts: `${date} ${t}`, open: o, high: h, low: l, close: c, volume: 0 });
  }
  return out;
}

function feed(setup, candles) {
  let sig = null;
  for (const c of candles) { const s = setup.onCandle(c); if (s) sig = s; }
  setup.end();
  return sig;
}

const D = '2025-01-06'; // a Monday

// Setup A fixtures: OR 09:15–10:14 → H 10040, L 9980, range 0.6%
const A_OR = { '09:30': [10000, 10040, 9980, 10000] };
// Setup B fixtures: OR 09:15–09:44 → H 10020, L 9990, range 0.3%
const B_OR = { '09:20': [10000, 10020, 9990, 10000] };
// Setup C fixtures: OR 09:15–09:19 → H 10010, L 9995
const C_OR = { '09:16': [10000, 10010, 9995, 10000] };

// ═════════════════════════════════════════════════════════════════════════════
section('1. Setup A — 60-minute first breakout');
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '10:30': 10050 }));
  assert(s.orHigh === 10040 && s.orLow === 9980, 'OR built from 09:15–10:14 candles (H 10040, L 9980)');
  assert(s.rangePct === 0.6, 'Range_Pct = (H − L) / day open × 100 = 0.6');
  assert(sig && sig.direction === 'LONG' && sig.signalTs === `${D} 10:30`, 'close above OR high → LONG signal');
  assert(sig.stopLevel === 9980, 'LONG stop level = OR low');
  assert(s.state === 'SIGNALLED', 'state SIGNALLED');
}
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '10:40': 9970 }));
  assert(sig && sig.direction === 'SHORT' && sig.stopLevel === 10040, 'close below OR low → SHORT, stop = OR high');
}
{
  const s = createSetup('A');
  feed(s, makeDay(D, { '09:30': [10000, 10030, 9980, 10000] })); // range 0.5% exactly
  assert(s.state === 'FILTERED' && s.reason === 'RANGE_TOO_SMALL', 'range exactly 0.5% → FILTERED (needs > 0.5%)');
}
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '10:30': [10000, 10100, 9990, 10000] }));
  assert(!sig && s.state === 'EXPIRED' && s.reason === 'NO_BREAKOUT', 'wick above OR high without a close → no signal');
}
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '10:14': 10050 }));
  assert(s.orHigh === 10050, '10:14 candle belongs to the OR (H becomes 10050)');
  assert(!sig, '10:14 close is not a breakout; flat 10:15 at OR high is not a close above it');
}
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '11:58': 10050 }));
  assert(sig && sig.signalTs === `${D} 11:58`, 'signal on 11:58 close (fill 11:59) is before the 12:00 cutoff');
}
{
  const s = createSetup('A');
  const sig = feed(s, makeDay(D, { ...A_OR, '11:59': 10050 }));
  assert(!sig && s.state === 'EXPIRED', 'signal on 11:59 close would fill at 12:00 → EXPIRED');
}
{
  const s = createSetup('A');
  assertThrows(() => s._to('SIGNALLED'), 'invalid transition WAITING_OR → SIGNALLED throws');
  feed(s, makeDay(D, { ...A_OR, '10:30': 10050 }));
  assertThrows(() => s._to('ARMED'), 'transition out of terminal SIGNALLED throws');
}

// ═════════════════════════════════════════════════════════════════════════════
section('2. Setup B — 30-minute retest');
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010, '10:10': 10030 }));
  assert(s.orHigh === 10020 && s.orLow === 9990 && s.rangePct === 0.3, 'OR 09:15–09:44 (H 10020, L 9990, 0.3%)');
  assert(s.breakoutTs === `${D} 09:50` && s.pullbackTs === `${D} 09:55`, 'breakout T0 and pullback recorded');
  assert(sig && sig.direction === 'LONG' && sig.signalTs === `${D} 10:10`, 'breakout → pullback → retest close above → LONG');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 9985, '09:55': 10000, '10:05': 9980 }));
  assert(sig && sig.direction === 'SHORT' && sig.stopLevel === 10020, 'downside sequence → SHORT, stop = OR high');
}
{
  const s = createSetup('B');
  feed(s, makeDay(D, { '09:20': [10000, 10060, 9990, 10000] })); // 0.7%
  assert(s.state === 'FILTERED' && s.reason === 'RANGE_TOO_LARGE', 'range > 0.5% → FILTERED');
}
{
  const s = createSetup('B');
  feed(s, makeDay(D, { '09:20': [10000, 10050, 10000, 10000] })); // 0.5% exactly
  assert(s.state !== 'FILTERED', 'range exactly 0.5% passes (0.5% or smaller)');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025 }));
  assert(!sig && s.state === 'DONE_FOR_DAY' && s.reason === 'RETEST_WINDOW_EXPIRED',
    'breakout that never pulls back → DONE_FOR_DAY after 60 min (continuation closes are not a retest)');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:52': 9980, '10:00': 10010, '10:05': 10030 }));
  assert(!sig && s.state === 'DONE_FOR_DAY' && s.reason === 'OPPOSITE_BREAK',
    'opposite-side close before pullback → DONE_FOR_DAY, no restart');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010, '10:00': 9985, '10:05': 10030 }));
  assert(!sig && s.reason === 'OPPOSITE_BREAK', 'opposite-side close after pullback → DONE_FOR_DAY');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010, '10:49': 10030 }));
  assert(sig && sig.signalTs === `${D} 10:49`, 'retest filling exactly T0 + 60 min (10:50) is allowed');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010, '10:50': 10030 }));
  assert(!sig && s.reason === 'RETEST_WINDOW_EXPIRED', 'retest filling at T0 + 61 min → DONE_FOR_DAY');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '13:30': 10025, '13:40': 10010, '13:58': 10030 }));
  assert(sig && sig.signalTs === `${D} 13:58`, 'retest filling at 13:59 is before maxEntryTime 14:00');
}
{
  const s = createSetup('B');
  const sig = feed(s, makeDay(D, { ...B_OR, '13:30': 10025, '13:40': 10010, '13:59': 10030 }));
  assert(!sig && s.reason === 'MAX_ENTRY_TIME', 'retest filling at 14:00 → DONE_FOR_DAY (MAX_ENTRY_TIME)');
}
{
  const s = createSetup('B', { entryCutoff: '15:00' });
  const sig = feed(s, makeDay(D, { ...B_OR, '13:30': 10025, '13:40': 10010, '14:10': 10030 }));
  assert(sig && sig.signalTs === `${D} 14:10`, 'maxEntryTime is configurable');
}
{
  const s = createSetup('B');
  feed(s, makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010 }, { lastTime: '10:00' }));
  assert(s.state === 'DONE_FOR_DAY' && s.reason === 'DAY_ENDED', 'data ending mid-sequence → DONE_FOR_DAY (DAY_ENDED)');
}
{
  const s = createSetup('B');
  feed(s, makeDay(D, B_OR, { lastTime: '09:44' }));
  s.end();
  assert(s.state === 'DATA_GAP' && s.reason === 'OR_INCOMPLETE', 'data ending inside the OR → DATA_GAP');
}

// ═════════════════════════════════════════════════════════════════════════════
section('3. Setup C — 5-minute reversal');
{
  const s = createSetup('C');
  const sig = feed(s, makeDay(D, { ...C_OR, '09:20': 10015, '09:40': 9990 }));
  assert(s.orHigh === 10010 && s.orLow === 9995 && s.orCandles === 5, 'OR 09:15–09:19 (5 candles, H 10010, L 9995)');
  assert(s.breakoutSide === 'UP' && s.breakoutTs === `${D} 09:20`, 'first eligible breakout candle is 09:20');
  assert(sig && sig.direction === 'SHORT' && sig.stopLevel === 10010, 'up-break then close below OR low → SHORT, stop = OR high');
}
{
  const s = createSetup('C');
  const sig = feed(s, makeDay(D, { ...C_OR, '09:20': 9990, '09:30': 10015 }));
  assert(sig && sig.direction === 'LONG' && sig.stopLevel === 9995, 'down-break then close above OR high → LONG, stop = OR low');
}
{
  const s = createSetup('C');
  const sig = feed(s, makeDay(D, { ...C_OR, '09:20': 10015, '09:25': 10005, '09:30': 10020 }));
  assert(!sig && s.state === 'EXPIRED' && s.reason === 'NO_REVERSAL', 'breakout without opposite close → EXPIRED (NO_REVERSAL)');
}
{
  const s = createSetup('C');
  const sig = feed(s, makeDay(D, { ...C_OR, '09:20': 10015, '11:58': 9990 }));
  assert(sig && sig.signalTs === `${D} 11:58`, 'reversal filling at 11:59 is allowed');
}
{
  const s = createSetup('C');
  const sig = feed(s, makeDay(D, { ...C_OR, '09:20': 10015, '11:59': 9990 }));
  assert(!sig && s.reason === 'NO_REVERSAL', 'reversal filling at 12:00 → EXPIRED');
}
{
  const s = createSetup('C');
  feed(s, makeDay(D, { '09:19': [10000, 10030, 10000, 10030] }));
  assert(s.orHigh === 10030, '09:19 candle belongs to the 5-min OR');
  assert(s.state === 'EXPIRED' && s.reason === 'NO_BREAKOUT', 'no close beyond the OR all morning → EXPIRED (NO_BREAKOUT)');
}
{
  const s = createSetup('C');
  feed(s, makeDay(D, C_OR, { omit: ['09:17'] }));
  assert(s.state === 'DATA_GAP' && s.reason === 'OR_COVERAGE', 'missing OR candle (4/5 < 90%) → DATA_GAP');
}

// ═════════════════════════════════════════════════════════════════════════════
section('4. Trade simulation');
{
  // LONG: signal 10:30 close 10050; fill candle 10:31 opens 10055; price later 10100; EOD 15:29 open
  const { trade, day } = simulateDay(D, makeDay(D, {
    ...A_OR, '10:30': 10050, '10:31': [10055, 10060, 10050, 10058], '13:00': 10100,
  }), 'A', { costPoints: 8 });
  assert(trade && trade.entryTs === `${D} 10:31` && trade.entryPrice === 10055, 'entry at next candle open (10:31 @ 10055)');
  assert(trade.riskPts === 75, 'risk = entry − OR low = 75');
  assert(trade.exitReason === 'EOD' && trade.exitTs === `${D} 15:29` && trade.exitPrice === 10100, 'EOD exit at 15:29 open');
  assert(trade.grossPts === 45 && trade.netPts === 37, 'gross 45, net 37 after 8-pt cost');
  assert(trade.r === 0.49, 'R = 37 / 75 = 0.49');
  assert(day.state === 'SIGNALLED', 'day record carries the setup state');
}
{
  // SHORT stopped: C short at 9990 (fill 09:41), close 10012 > OR high at 10:00 → exit 10:01 open
  const { trade } = simulateDay(D, makeDay(D, {
    ...C_OR, '09:20': 10015, '09:40': 9990, '10:00': 10012, '10:01': [10014, 10020, 10010, 10016],
  }), 'C', { costPoints: 8 });
  assert(trade.direction === 'SHORT' && trade.entryPrice === 9990 && trade.riskPts === 20, 'SHORT entry 9990, risk 20');
  assert(trade.exitReason === 'STOP' && trade.stopSignalTs === `${D} 10:00`, 'close above OR high triggers stop');
  assert(trade.exitTs === `${D} 10:01` && trade.exitPrice === 10014, 'stop fills at next candle open (10014)');
  assert(trade.grossPts === -24 && trade.netPts === -32 && trade.r === -1.6, 'gross −24, net −32, R −1.6 (slips past 1R)');
}
{
  const { trade } = simulateDay(D, makeDay(D, {
    ...A_OR, '10:30': 10050, '11:00': 10060, '11:01': [10060, 10061, 10050, 10055],
    '11:10': [10055, 10056, 9970, 9995], '11:20': [9995, 9996, 9975, 9985],
  }), 'A');
  assert(trade.exitReason === 'EOD', 'intraday wicks below the stop without a close do not stop out');
}
{
  const r = runBacktest(makeDay(D, { ...A_OR, '10:30': 10050, '11:00': 9970, '11:30': 10100 }), { setups: ['A'] });
  assert(r.trades.length === 1 && r.trades[0].exitReason === 'STOP', 'stopped out once; a later breakout is not re-entered');
}
{
  const { trade, day } = simulateDay(D, makeDay(D, { ...A_OR, '10:30': 10050, '10:31': [9970, 9975, 9965, 9970] }), 'A');
  assert(!trade && day.skipped === 'ENTRY_BEYOND_STOP', 'next-open fill beyond the stop → trade skipped');
}
{
  const { trade } = simulateDay(D, makeDay(D, { ...A_OR, '10:30': 10050, '15:28': 9970, '15:29': [9965, 9970, 9960, 9968] }), 'A');
  assert(trade.exitReason === 'STOP' && trade.exitTs === `${D} 15:29` && trade.exitPrice === 9965, 'stop on 15:28 close exits at 15:29 open as STOP');
}
{
  const { trade } = simulateDay(D, makeDay(D, { ...A_OR, '10:30': 10050, '14:00': 10080 }, { lastTime: '15:10' }), 'A');
  assert(trade.exitReason === 'EOD_DATA_END' && trade.exitTs === `${D} 15:10` && trade.exitPrice === 10080,
    'data ending before 15:29 → exit at last close (EOD_DATA_END)');
}
{
  const { trade } = simulateDay(D, makeDay(D, { ...A_OR, '10:30': 10050 }), 'A', { costPoints: 0 });
  assert(trade.netPts === trade.grossPts, 'cost 0 → net equals gross');
}
{
  const { trade, day } = simulateDay(D, makeDay(D, A_OR, { omit: ['09:15'] }), 'A');
  assert(!trade && day.state === 'DATA_GAP' && day.reason === 'NO_OPEN_CANDLE', 'missing 09:15 candle → DATA_GAP');
}
{
  const omit = Array.from({ length: 10 }, (_, i) => `09:${40 + i}`);
  const { day } = simulateDay(D, makeDay(D, A_OR, { omit }), 'A');
  assert(day.state === 'DATA_GAP' && day.reason === 'OR_COVERAGE', '10 of 60 OR candles missing (83%) → DATA_GAP');
}
{
  const two = [
    ...makeDay('2025-01-06', { ...A_OR, '10:30': 10050 }),
    ...makeDay('2025-01-07', { ...A_OR, '10:30': 9970 }),
  ];
  const r = runBacktest(two, { setups: ['A', 'B', 'C'] });
  assert(r.days.length === 6, 'runBacktest: one day record per setup per day');
  assert(r.trades.filter((t) => t.setup === 'A').length === 2, 'runBacktest: setup A trades both days independently');
}
{
  const r = runBacktest(makeDay(D, { ...A_OR, '10:30': 10050 }, { lastTime: '12:29' }), { setups: ['A'] });
  assert(r.trades.length === 0 && r.days[0].reason === 'SHORT_SESSION', 'session ending 12:29 (special session) → not traded');
}
{
  const t = new TradeLifecycle();
  assertThrows(() => t.to('CLOSED'), 'trade lifecycle: PENDING_ENTRY → CLOSED throws');
  t.to('OPEN'); t.to('CLOSED');
  assertThrows(() => t.to('OPEN'), 'trade lifecycle: CLOSED → OPEN throws');
}

// ═════════════════════════════════════════════════════════════════════════════
section('5. Intraday data layer');
{
  assert(parseTimestamp('2015-01-09 09:15:00') === '2015-01-09 09:15', 'Kaggle "YYYY-MM-DD HH:MM:SS"');
  assert(parseTimestamp('2015-01-09T09:15:00+05:30') === '2015-01-09 09:15', 'ISO with +05:30');
  assert(parseTimestamp('2015-01-09T03:45:00Z') === '2015-01-09 09:15', 'ISO UTC converted to IST');
  assert(parseTimestamp('2015-01-09 03:45:00+0000') === '2015-01-09 09:15', '+0000 offset converted to IST');
  assert(parseTimestamp('20150109', '09:15') === '2015-01-09 09:15', 'separate YYYYMMDD + time columns');
  assert(parseTimestamp('09-01-2015', '9:15') === '2015-01-09 09:15', 'DD-MM-YYYY (day first) + H:MM');
  assert(parseTimestamp('09/01/2015 09:15') === '2015-01-09 09:15', 'DD/MM/YYYY');
  assert(parseTimestamp('garbage') === null, 'unparseable → null');
}
{
  assert(detectLabelShift(['2025-01-06 09:16', '2025-01-06 15:30', '2025-01-07 09:16']) === -1, 'first candle 09:16 → close-labelled');
  assert(detectLabelShift(['2025-01-06 09:15', '2025-01-07 09:15']) === 0, 'first candle 09:15 → open-labelled');
}
{
  const idx = mapHeader('Date,Time,Open,High,Low,Close');
  assert(idx.date === 0 && idx.time === 1 && idx.volume === -1, 'header: separate date/time, no volume');
  assertThrows(() => mapHeader('date,open,high,close'), 'header without low → error');
}
(async () => {
  const tmp = path.join(os.tmpdir(), `drishti-p12-${process.pid}.csv`);
  fs.writeFileSync(tmp, [
    'date,open,high,low,close,volume',
    '2025-01-06 09:16:00,10000,10010,9990,10005,0',  // close-labelled
    '2025-01-06 09:17:00,10005,10008,10000,10002,0',
    '2025-01-06 15:30:00,10100,10101,10099,10100,0',
    '2025-01-06 15:31:00,10100,10101,10099,10100,0', // post-close → dropped
    '2025-01-06 09:18:00,10002,9000,10000,10001,0',  // high < open → invalid
    'not,a,row',
    '2025-01-07 09:16:00,10200,10210,10190,10205,0',
  ].join('\n'));
  const db = new Database(':memory:');
  const store = createStore(db);
  const r = await importCsv(tmp, { symbol: 'NIFTY', source: 'TEST', store });
  fs.unlinkSync(tmp);
  const rows = store.getRange('NIFTY', '2025-01-06', '2025-01-07');
  assert(r.shiftMin === -1, 'CSV import detects close labels and shifts −1 min');
  assert(rows[0].ts === '2025-01-06 09:15' && rows[0].open === 10000, 'first stored candle is 09:15');
  assert(rows.some((x) => x.ts === '2025-01-06 15:29') && !rows.some((x) => x.ts > '2025-01-06 15:29' && x.ts < '2025-01-07'),
    'post-15:29 candles dropped');
  assert(r.inserted === 4 && r.bad === 2 && r.outOfSession === 1, `counts: 4 inserted, 2 bad, 1 out-of-session (got ${r.inserted}/${r.bad}/${r.outOfSession})`);
  assert(store.lastDate('NIFTY') === '2025-01-07', 'lastDate returns latest trading date');
  fs.writeFileSync(tmp, 'date,open,high,low,close\n2025-01-07 09:15,10300,10310,10290,10305');
  await importCsv(tmp, { symbol: 'NIFTY', store });
  fs.unlinkSync(tmp);
  assert(store.getRange('NIFTY', '2025-01-07', '2025-01-07')[0].open === 10300, 're-import upserts (no duplicates)');
  assert(store.dayCounts('NIFTY').length === 2, 'dayCounts groups by date');

  // Upstox response parsing (newest first, includes post-close candles)
  const up = parseUpstoxCandles([
    ['2025-01-03T15:35:00+05:30', 1, 1, 1, 1, 0, 0],
    ['2025-01-03T15:29:00+05:30', 23985.5, 23991.8, 23980.75, 23990.15, 0, 0],
    ['2025-01-03T09:15:00+05:30', 24000, 24010, 23990, 24005, 0, 0],
  ], 'NIFTY');
  assert(up.length === 2 && up[0].ts === '2025-01-03 09:15' && up[1].ts === '2025-01-03 15:29', 'Upstox candles: session only, oldest first');
  assertThrows(() => parseUpstoxCandles([['2025-01-03T09:15:00Z', 1, 1, 1, 1, 0, 0]], 'NIFTY'), 'Upstox non-IST timestamp → error');

  const ch = monthChunks('2024-11-15', '2025-02-10');
  assert(ch.length === 4 && ch[0].from === '2024-11-15' && ch[0].to === '2024-11-30' &&
         ch[1].from === '2024-12-01' && ch[2].to === '2025-01-31' && ch[3].to === '2025-02-10',
    'monthChunks splits on calendar months across a year boundary');

  // ═══════════════════════════════════════════════════════════════════════════
  section('6. Report statistics');
  const mk = (date, netPts, r) => ({ date, entryTs: `${date} 10:00`, grossPts: netPts + 8, netPts, r, exitReason: 'EOD' });
  const s = summarize([mk('2025-01-01', 100, 1), mk('2025-01-02', -50, -1), mk('2025-01-03', -70, -1), mk('2025-01-06', 40, 0.6)]);
  assert(s.trades === 4 && s.wins === 2 && s.winRate === 0.5, 'win rate on net points');
  assert(s.netPts === 20 && s.grossPts === 52, 'net and gross totals');
  assert(s.maxDrawdownPts === 120, 'max drawdown 120 pts (peak +100 → −20)');
  assert(s.maxConsecLosses === 2, 'max consecutive losses 2');
  assert(s.profitFactor === 1.17, 'profit factor 140 / 120 = 1.17');
  assert(s.expectancyR === -0.1, 'expectancy R = mean R');
  assert(summarize([]).trades === 0, 'empty trade list');

  // ═══════════════════════════════════════════════════════════════════════════
  section('7. ORB API result building');
  // Mon 2025-01-06: A long; Tue 2025-01-07: A short; Wed 2025-01-08: B long (A filtered)
  const base = buildBase([
    ...makeDay('2025-01-06', { ...A_OR, '10:30': 10050 }),
    ...makeDay('2025-01-07', { ...A_OR, '10:30': 9970 }),
    ...makeDay('2025-01-08', { ...B_OR, '09:50': 10025, '09:55': 10010, '10:10': 10030 }),
  ]);
  assert(base.dates.length === 3 && base.trades.every((t) => t.id === `${t.date}-${t.setup}`), 'base: dates and trade ids');
  assert(base.trades.every((t) => t.netPts === t.grossPts), 'base backtest is zero-cost');

  const all = buildResults(base, parseResultsQuery({ cost: '4' }));
  assert(all.trades.every((t) => t.netPts === Math.round((t.grossPts - 4) * 100) / 100), 'cost applied to every trade');
  assert(all.summary.combined.trades === all.trades.length && all.summary.A.trades === 2, 'combined and per-setup summaries');
  assert(all.days.length === 3 && all.days[2].setups.A.reason === 'RANGE_TOO_SMALL', 'day rows carry no-trade reasons');
  assert(all.days[0].setups.A.tradeId === '2025-01-06-A', 'day rows link to trade ids');
  const eq = all.equity.combined;
  assert(eq.length === 3 && eq[2].value === Math.round(all.trades.reduce((x, t) => x + t.netPts, 0) * 100) / 100,
    'combined equity ends at total net points');

  const longA = buildResults(base, parseResultsQuery({ setups: 'A', directions: 'LONG', cost: '0' }));
  assert(longA.trades.length === 1 && longA.trades[0].date === '2025-01-06', 'setup + direction filter');
  assert(!('B' in longA.summary) && 'combined' in longA.summary, 'only selected setups summarised');
  const tue = buildResults(base, parseResultsQuery({ weekdays: '2' }));
  assert(tue.trades.length === 1 && tue.days.length === 1 && tue.days[0].date === '2025-01-07', 'weekday filter (Tue)');
  const range = buildResults(base, parseResultsQuery({ from: '2025-01-07', to: '2025-01-07' }));
  assert(range.period.from === '2025-01-07' && range.period.tradingDays === 1, 'date range filter');

  const day = buildDay(base, makeDay('2025-01-07', { ...A_OR, '10:30': 9970 }), '2025-01-07', 8);
  assert(day.prevDate === '2025-01-06' && day.nextDate === '2025-01-08', 'day detail prev / next trading dates');
  assert(day.setups.A.trade.netPts === day.setups.A.trade.grossPts - 8 && day.setups.B.trade === null, 'day detail trades with cost');
  assert(day.candles.length === 375, 'day detail candles');

  assertThrows(() => parseResultsQuery({ setups: 'A,X' }), 'invalid setup → error');
  assertThrows(() => parseResultsQuery({ cost: '-1' }), 'negative cost → error');
  assertThrows(() => parseResultsQuery({ from: '06/01/2025' }), 'bad date format → error');
  try { parseResultsQuery({ weekdays: '9' }); } catch (e) { assert(e instanceof BadRequest, 'validation errors are BadRequest (HTTP 400)'); }

  // ═══════════════════════════════════════════════════════════════════════════
  section('8. Exit-rule hook and research rules');
  // Setup A LONG: fill 10:31 @ 10055, stop 9980, risk 75
  const LONG_DAY = { ...A_OR, '10:30': 10050, '10:31': [10055, 10060, 10050, 10058] };
  const sim = (bars, rule) => simulateDay(D, makeDay(D, { ...LONG_DAY, ...bars }), 'A', { costPoints: 0, exitRule: rule }).trade;

  const plain = simulateDay(D, makeDay(D, LONG_DAY), 'A', { costPoints: 0 }).trade;
  const nullRule = sim({}, () => ({ intrabar: () => null, onClose: () => null }));
  assert(JSON.stringify(plain) === JSON.stringify(nullRule), 'a rule that never fires leaves the trade unchanged');

  let t = sim({ '11:00': [10100, 10140, 10095, 10120] }, exitRules.target({ r: 1 }));
  assert(t.exitReason === 'TARGET' && t.exitTs === `${D} 11:00` && t.exitPrice === 10130, 'target 1R fills at entry + risk (10130) inside the candle');
  t = sim({ '11:00': [10150, 10160, 10140, 10155] }, exitRules.target({ r: 1 }));
  assert(t.exitPrice === 10150, 'target gapped through → fills at the open (10150)');
  t = sim({ '11:00': [10058, 10140, 9970, 9975] }, exitRules.target({ r: 1 }));
  assert(t.exitReason === 'TARGET', 'target touched intrabar wins over a stop close on the same candle');

  t = sim({ '11:00': 10120, '11:30': 10085, '11:31': [10084, 10086, 10080, 10082] }, exitRules.giveback({ activateR: 0.75, givebackPct: 0.5 }));
  assert(t.exitReason === 'GIVEBACK' && t.stopSignalTs === `${D} 11:30` && t.exitPrice === 10084,
    'giveback: peak +65 (≥ 0.75R), close at +30 (≤ 50%) → exit next open');
  t = sim({ '11:00': 10100, '11:30': 10070 }, exitRules.giveback({ activateR: 0.75, givebackPct: 0.5 }));
  assert(t.exitReason === 'EOD', 'giveback not armed below +0.75R (peak +45)');
  t = sim({ '11:00': 10110, '11:30': 10080 }, exitRules.giveback({ activatePts: 50, givebackPct: 0.5 }));
  assert(t.exitReason === 'GIVEBACK', 'giveback with a +50 pt activation');

  t = sim({ '11:00': 10120, '11:30': 10058 }, exitRules.breakeven({ activateR: 0.75, offsetPts: 4 }));
  assert(t.exitReason === 'BREAKEVEN' && t.stopSignalTs === `${D} 11:30`, 'breakeven: armed at +0.75R, close below entry + 4 → exit');
  t = sim({ '11:00': 10100, '11:30': 10058 }, exitRules.breakeven({ activateR: 0.75, offsetPts: 4 }));
  assert(t.exitReason === 'EOD', 'breakeven not armed at +45 (< 0.75R)');
  t = sim({ '11:00': 10120, '11:30': 9970 }, exitRules.breakeven({ activateR: 0.75, offsetPts: 4 }));
  assert(t.exitReason === 'STOP', 'OR stop takes precedence when both fire on the same close');

  const ema5 = new Map([[`${D} 11:04`, { close: 10090, ema: 10095 }], [`${D} 10:44`, { close: 10058, ema: 10070 }]]);
  t = sim({ '11:00': 10100, '11:04': 10090 }, exitRules.emaTrail({ activateR: 0.5, ema5 }));
  assert(t.exitReason === 'EMA_TRAIL' && t.stopSignalTs === `${D} 11:04`, '5m close below EMA after +0.5R → exit at next open');
  t = sim({}, exitRules.emaTrail({ activateR: 0.5, ema5 }));
  assert(t.exitReason === 'EOD', 'EMA trail ignores 5m closes below EMA before +0.5R');

  const bars5 = exitRules.build5mEma([
    ...makeDay(D, { '09:19': 10010, '09:24': 10020, '09:29': 10030 }, { lastTime: '09:29' }),
  ], 2);
  const k = [...bars5.keys()];
  assert(k[0] === `${D} 09:24` && k[1] === `${D} 09:29`, '5m bars keyed by their last minute (09:24, 09:29); EMA starts after the seed');
  assert(bars5.get(`${D} 09:24`).ema === 10015 && Math.abs(bars5.get(`${D} 09:29`).ema - (10030 * 2 / 3 + 10015 / 3)) < 1e-9,
    '5m EMA: SMA seed then 2/(n+1) smoothing');

  t = sim({ '11:00': 10080, '11:30': 10066, '11:31': [10065, 10066, 10060, 10062] }, exitRules.giveback({ activatePct: 0.2, givebackPct: 0.5 }));
  assert(t.exitReason === 'GIVEBACK', 'giveback activatePct 0.2: +25 ≥ 0.20% of 10055 (20.1), close +11 ≤ 50% → exit');
  t = sim({ '11:00': 10070, '11:30': 10060 }, exitRules.giveback({ activatePct: 0.2, givebackPct: 0.5 }));
  assert(t.exitReason === 'EOD', 'giveback activatePct 0.2 not armed at +15');

  const fwd = exitRules.exitRuleFromConfig({ A: { rule: 'GIVEBACK', activatePct: 0.2, givebackPct: 0.5 }, B: null, C: null });
  assert(fwd({ setup: 'A', dir: 1, entryPrice: 10055, risk: 75 }) !== null, 'forward config: A gets the giveback rule');
  assert(fwd({ setup: 'B', dir: 1, entryPrice: 10055, risk: 75 }) === null, 'forward config: B keeps the baseline exit');
  assert(exitRules.exitRuleFromConfig({ A: null, B: null }) === null, 'all-baseline config → no rule');
  assertThrows(() => exitRules.exitRuleFromConfig({ A: { rule: 'NOPE' } }), 'unknown rule name → error');
  assert(exitRules.exitRuleFromConfig(require('../config').ORB_FORWARD_EXITS) !== null, 'config.ORB_FORWARD_EXITS is valid');

  const pe = exitRules.prevDailyEma([
    { date: '2025-01-01', close: 100 }, { date: '2025-01-02', close: 110 }, { date: '2025-01-03', close: 130 },
  ], 2);
  assert(!pe.has('2025-01-02') && pe.get('2025-01-03') === 105, 'daily EMA for a date uses closes up to the previous day only');


  // ═══════════════════════════════════════════════════════════════════════════
  section('9. Live session minute builder');
  {
    const L = '2025-01-06';
    const at = (hhmm, sec = 0) => labelToMs(`${L} ${hhmm}`) + sec * 1000;
    const b = new SessionMinuteBuilder({ startedAt: at('09:00') });
    assert(b.onTick(at('09:14', 59.9), 1).ignored === 'OUT_OF_SESSION', 'tick at 09:14:59.9 ignored (pre-open)');
    const first = b.onTick(at('09:15', 0.3), 100);
    assert(first.opened && first.opened.ts === `${L} 09:15` && first.opened.open === 100 && !first.opened.partial, '09:15 bar opens on the first session tick, not partial');
    b.onTick(at('09:15', 20), 104); b.onTick(at('09:15', 40), 98); b.onTick(at('09:15', 10), 99);
    const roll = b.onTick(at('09:16', 0.5), 101);
    assert(roll.closed && roll.closed.high === 104 && roll.closed.low === 98 && roll.closed.close === 98 && roll.closed.ticks === 4,
      '09:15 closes on the first 09:16 tick; a late tick updates high/low but not the close');
    assert(roll.opened.open === 101, 'the rollover tick is the next bar open (fill price)');
    assert(b.onTick(at('09:15', 59), 50).ignored === 'OUT_OF_ORDER', 'tick for an earlier minute ignored');
    const gap = b.onTick(at('09:19', 1), 102);
    assert(gap.opened.gapBefore === 2, 'two silent minutes → gapBefore 2');
    assert(!b.onTick(at('15:29', 59.9), 103).ignored, '15:29:59.9 accepted');
    assert(b.onTick(at('15:30', 0), 103).ignored === 'OUT_OF_SESSION', '15:30:00 ignored');
    assert(b.onTick(at('15:40'), 1).ignored === 'OUT_OF_SESSION' && b.onTick(at('16:00'), 1).ignored === 'OUT_OF_SESSION', 'post-close 15:40 / 16:00 ignored');
    const fin = b.finalize();
    assert(fin && fin.ts === `${L} 15:29` && b.finalize() === null, 'finalize closes the 15:29 bar once');
    const mid = new SessionMinuteBuilder({ startedAt: at('10:00', 25) });
    assert(mid.onTick(at('10:00', 26), 1).opened.partial === true, 'builder started mid-minute → first bar partial');
    assert(mid.onTick(at('10:01', 0.2), 1).opened.partial === false, 'next minute is clean');
  }

  // Fixture days (all setups run on each)
  const FIXTURES = {
    'A long, giveback': makeDay(D, { ...A_OR, '10:30': 10050, '10:31': [10055, 10060, 10050, 10058], '11:00': 10120, '11:30': 10085 }),
    'A fill beyond stop': makeDay(D, { ...A_OR, '10:30': 10050, '10:31': [9970, 9975, 9960, 9965] }),
    'C short, stopped': makeDay(D, { ...C_OR, '09:20': 10015, '09:40': 9990, '10:00': 10012, '10:01': [10014, 10020, 10010, 10016] }),
    'B retest long': makeDay(D, { ...B_OR, '09:50': 10025, '09:55': 10010, '10:00': 10030, '13:00': 10060 }),
    'data gap in day': makeDay(D, { ...A_OR, '10:30': 10050, '12:00': 10090 }, { omit: ['10:31', '10:32', '11:00'] }),
  };
  const fwdRule = exitRules.exitRuleFromConfig(config.ORB_FORWARD_EXITS);

  // ═══════════════════════════════════════════════════════════════════════════
  section('10. Live engine = backtest');
  for (const [name, candles] of Object.entries(FIXTURES)) {
    const e = new OrbLiveEngine({ date: D, costPoints: 4, exitRule: fwdRule });
    const evs = [...e.replay(candles), ...e.endOfDay()];
    const rows = Object.fromEntries(e.dayRows().map((r) => [r.setup, r]));
    let ok = true;
    for (const id of ['A', 'B', 'C']) {
      const { day, trade } = simulateDay(D, candles, id, { costPoints: 4, exitRule: fwdRule });
      const exit = evs.find((x) => x.type === 'EXIT' && x.setup === id);
      if (JSON.stringify(exit ? exit.trade : null) !== JSON.stringify(trade)) ok = false;
      if (JSON.stringify(rows[id]) !== JSON.stringify(day)) ok = false;
    }
    assert(ok, `${name}: engine trades and day rows identical to simulateDay (A, B, C)`);
  }
  {
    const e = new OrbLiveEngine({ date: D, costPoints: 4 });
    const evs = e.replay(FIXTURES['A fill beyond stop']);
    assert(evs.some((x) => x.type === 'SKIPPED' && x.setup === 'A' && x.reason === 'ENTRY_BEYOND_STOP'), 'fill beyond stop → SKIPPED event');
    const e2 = new OrbLiveEngine({ date: D, costPoints: 4 });
    const evs2 = e2.replay(FIXTURES['C short, stopped']);
    const order = evs2.filter((x) => x.setup === 'C' && ['SIGNAL', 'ENTRY', 'EXIT_PENDING', 'EXIT'].includes(x.type)).map((x) => x.type).join('>');
    assert(order === 'SIGNAL>ENTRY>EXIT_PENDING>EXIT', `C event order SIGNAL > ENTRY > EXIT_PENDING > EXIT (${order})`);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section('11. Paper runner on synthetic ticks');
  const busLog = () => { const emitted = []; return { emitted, emit: (ev, p) => emitted.push({ ev, p }) }; };
  const newStore = () => createPaperStore(new Database(':memory:'));
  /**
   * Drives a runner through `candles` as ticks. opts: { store, bus, startAt 'HH:MM:SS', dropMinutes [],
   * fetch(clock) → candles, until 'HH:MM', finish }
   */
  async function drive(candles, opts = {}) {
    const store = opts.store || newStore();
    const bus = opts.bus || busLog();
    let clock = opts.startAt ? labelToMs(`${D} ${opts.startAt.slice(0, 5)}`) + Number(opts.startAt.slice(6) || 0) * 1000 : labelToMs(`${D} 09:00`);
    const runner = new OrbPaperRunner({
      store, bus, executor: new OrbPaperExecutor(), costPoints: 4, exitRule: fwdRule, version: 'test', log: () => {},
      now: () => clock,
      fetchIntraday: opts.fetch ? async () => opts.fetch(clock) : async () => candles.filter((c) => labelToMs(c.ts) + 60000 <= clock),
    });
    await runner.startDay(D);
    for (const c of candles) {
      if (opts.until && c.ts.slice(11) >= opts.until) break;
      for (const [ms, p] of syntheticTicks(c, labelToMs)) {
        if (ms < clock) continue;
        if ((opts.dropMinutes || []).includes(c.ts.slice(11))) continue;
        clock = ms;
        runner.onTick({ symbol: 'NIFTY', ltp: p, timestamp: ms });
      }
    }
    await runner.idle();
    if (opts.finish !== false) { clock = labelToMs(`${D} 15:30`) + 5000; await runner.finishDay(); }
    return { store, bus, runner, setClock: (ms) => { clock = ms; } };
  }
  const strip = (t) => t && (({ status, recovered, signalClose, orderId, ...x }) => x)(t);
  const paperVsBacktest = (store, candles) => ['A', 'B', 'C'].every((id) => {
    const p = store.trades('test').find((t) => t.setup === id);
    const { trade } = simulateDay(D, candles, id, { costPoints: 4, exitRule: fwdRule });
    return JSON.stringify(strip(p) || null) === JSON.stringify(trade);
  });

  for (const [name, candles] of Object.entries(FIXTURES)) {
    const { store } = await drive(candles);
    assert(paperVsBacktest(store, candles), `${name}: ticks → paper trades identical to the backtest`);
  }
  {
    const candles = FIXTURES['A long, giveback'];
    const { store, bus } = await drive(candles);
    const t = store.trades('test')[0];
    assert(t.status === 'CLOSED' && t.exitReason === 'GIVEBACK' && !t.recovered && t.orderId, 'A trade closed by GIVEBACK, not recovered, has a paper order id');
    assert(bus.emitted.filter((x) => x.ev === EVENTS.ORB_ENTRY_FILLED).length === 1 && bus.emitted.filter((x) => x.ev === EVENTS.ORB_EXIT_FILLED).length === 1,
      'one ORB_ENTRY_FILLED and one ORB_EXIT_FILLED emitted');
    const live = store.liveCandles('NIFTY', D);
    assert(live.length === 375 && live.every((c) => c.source === 'WS' && !c.partial), '375 live WS candles stored, none partial');
    const again = await drive(candles, { store, bus: busLog() });
    assert(again.bus.emitted.length === 0, 'replaying the same day on the same store emits nothing (journal is idempotent)');
    assert(store.events(D, 'test').length > 0 && store.days(D, 'test').length === 3, 'events and 3 day rows recorded');
  }
  {
    const candles = FIXTURES['A long, giveback'];
    const { store, bus } = await drive(candles, { dropMinutes: ['10:30', '10:31', '10:32'] });
    const t = store.trades('test').find((x) => x.setup === 'A');
    assert(paperVsBacktest(store, candles), 'feed gap over signal + fill minutes → recovered from REST, trade identical to backtest');
    assert(t.recovered === true, 'trade filled on a backfilled minute is marked recovered');
    assert(store.liveCandles('NIFTY', D).filter((c) => c.source === 'REST').length === 3, 'the 3 missing minutes stored as REST candles');
    assert(bus.emitted.some((x) => x.ev === EVENTS.ORB_ENTRY_FILLED && x.p.recovered), 'entry alert flagged recovered');
  }
  {
    const candles = FIXTURES['A long, giveback'];
    const first = await drive(candles, { until: '10:45', finish: false });
    const { store } = await drive(candles, { store: first.store, startAt: '11:05:20' });
    assert(paperVsBacktest(store, candles), 'restart mid-day (down 10:45–11:05:20) → day rebuilt, trades identical to backtest');
    assert(store.liveCandles('NIFTY', D).length === 375, 'all 375 minutes present after restart recovery');
  }
  {
    const candles = FIXTURES['A long, giveback'];
    let calls = 0;
    const { store } = await drive(candles, {
      startAt: '10:20:30',
      fetch: (clock) => { calls++; if (calls === 1) throw new Error('HTTP 503'); return candles.filter((c) => labelToMs(c.ts) + 60000 <= clock); },
    });
    assert(calls >= 2 && paperVsBacktest(store, candles), 'REST failure during recovery → retried at the next bar, trades still identical');
  }
  {
    const candles = FIXTURES['A long, giveback'];
    const { runner, bus, setClock } = await drive(candles, { until: '11:10', finish: false });
    setClock(labelToMs(`${D} 11:10`) + 25000);
    runner.checkClock();
    assert(!bus.emitted.some((x) => x.ev === EVENTS.FEED_STALE), 'no FEED_STALE 25 s after the last tick');
    setClock(labelToMs(`${D} 11:10`) + 31000);
    runner.checkClock(); runner.checkClock();
    assert(bus.emitted.filter((x) => x.ev === EVENTS.FEED_STALE).length === 1, 'FEED_STALE once after 30 s of silence');
    assert(bus.emitted.some((x) => x.ev === EVENTS.ORB_BREAKER_WARNING && x.p.reason === 'FEED_DOWN_WITH_POSITION'), 'open position during the silence → breaker warning (log-only)');
  }
  {
    const candles = FIXTURES['C short, stopped'];
    const { runner, store } = await drive(candles);
    let r = await runner.reconcile();
    assert(r.ok && r.candles.matched === 375 && r.trades.every((t) => t.match), 'reconcile: identical official candles → all match');
    runner.fetchIntraday = async () => candles.map((c) => (c.ts.endsWith('12:00') ? { ...c, high: c.high + 3 } : c));
    r = await runner.reconcile();
    assert(!r.ok && r.candles.mismatched.length === 1 && r.candles.mismatched[0].ts === `${D} 12:00`, 'reconcile flags the one official candle that differs');
    assert(store.getReconcile(D, 'test') && /Candles: 374\/375/.test(store.getReconcile(D, 'test').summary), 'reconcile result stored with a summary');
    const r2 = reconcileDay({ date: D, live: candles.map((c) => ({ ...c, source: 'WS' })), official: candles, paperTrades: [], costPoints: 4 });
    assert(!r2.ok && r2.trades.find((t) => t.setup === 'C').diffs[0] === 'PAPER_HAS_NO_TRADE', 'missing paper trade is reported');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section('12. Upstox feed decoding, paper API, Telegram text');
  {
    const protobuf = require('protobufjs');
    const root = await protobuf.load(path.join(__dirname, '..', 'data', 'sources', 'proto', 'MarketDataFeedV3.proto'));
    const FR = root.lookupType('com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse');
    const ltt = labelToMs(`${D} 10:00`) + 1500;
    const buf = FR.encode(FR.fromObject({
      type: 1, currentTs: ltt,
      feeds: { 'NSE_INDEX|Nifty 50': { fullFeed: { indexFF: {
        ltpc: { ltp: 24123.45, ltt, cp: 24000 },
        marketOHLC: { ohlc: [{ interval: '1d', open: 1, high: 2, low: 0.5, close: 1.5, ts: ltt }, { interval: 'I1', open: 24120, high: 24125, low: 24110, close: 24123.45, ts: labelToMs(`${D} 10:00`) }] },
      } } }, 'NSE_INDEX|Nifty Bank': { ltpc: { ltp: 50000, ltt } } },
    })).finish();
    const msg = FR.toObject(FR.decode(buf), { enums: String, longs: Number });
    const out = parseFeedMessage(msg, { 'NSE_INDEX|Nifty 50': 'NIFTY' });
    assert(out.ticks.length === 1 && out.ticks[0].symbol === 'NIFTY' && out.ticks[0].ltp === 24123.45 && out.ticks[0].timestamp === ltt,
      'protobuf full index feed → one NIFTY tick with exchange ltt; unsubscribed key ignored');
    assert(out.ticks[0].exchangeBar && out.ticks[0].exchangeBar.open === 24120, 'Upstox I1 candle carried as exchangeBar');
    const info = FR.toObject(FR.decode(FR.encode(FR.fromObject({ type: 2, marketInfo: { segmentStatus: { NSE_INDEX: 2 } } })).finish()), { enums: String, longs: Number });
    assert(parseFeedMessage(info, {}).status.NSE_INDEX === 'NORMAL_OPEN', 'market_info → segment status NORMAL_OPEN');
    const ltpcOnly = parseFeedMessage({ feeds: { 'NSE_INDEX|Nifty 50': { ltpc: { ltp: 1, ltt: 5 } } } }, { 'NSE_INDEX|Nifty 50': 'NIFTY' });
    assert(ltpcOnly.ticks[0].exchangeBar === null, 'ltpc-mode tick has no exchangeBar');
  }
  {
    const { store } = await drive(FIXTURES['A long, giveback']);
    store.setStatus({ version: 'test', phase: 'LIVE', date: D, setups: [] });
    const st = paperApi.buildStatus(store, 'test');
    assert(st.online === true && st.status.phase === 'LIVE', 'status: fresh heartbeat → online');
    assert(paperApi.buildStatus(store, 'test', Date.now() + 11000).online === false, 'status: heartbeat older than 10 s → offline');
    const day = paperApi.buildDay(store, 'test', D);
    assert(day.candles.length === 375 && day.setups.A.trade && day.setups.A.trade.exitReason === 'GIVEBACK' && day.events.length > 0, 'day: candles, setup records with trade, events');
    const h = paperApi.buildHistory(store, 'test');
    assert(h.summary.combined.trades === store.trades('test').length && h.days[0].date === D && h.equity.length === 1, 'history: summary, per-day row, equity');
  }
  {
    const trade = { direction: 'LONG', entryPrice: 10055, entryTs: `${D} 10:31`, stopLevel: 9980, riskPts: 75, exitReason: 'GIVEBACK', exitPrice: 10084, exitTs: `${D} 11:31`, netPts: 25, r: 0.33 };
    assert(/Setup A LONG @ 10055 \(10:31\)/.test(telegramText(EVENTS.ORB_ENTRY_FILLED, { setup: 'A', trade, version: 'v' })), 'Telegram entry text');
    assert(/exit GIVEBACK @ 10084/.test(telegramText(EVENTS.ORB_EXIT_FILLED, { setup: 'A', trade, version: 'v' })) && telegramText(EVENTS.ORB_SIGNAL, {}) === null,
      'Telegram exit text; no message for plain signals');
  }

  console.log(`\n${'═'.repeat(64)}\n  Phase 12: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(`\nFatal: ${err.stack}`);
  process.exit(1);
});
