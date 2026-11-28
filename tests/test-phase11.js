/**
 * @file test-phase11.js
 * @description Phase 11 test suite — reversal signals as SMM trades.
 *
 * Covers Tasks 18 (a)–(l) and Gate 8:
 *   (a) LONG hits target → R ≈ +RR - cost
 *   (b) LONG hits stop → ≈ -1 - cost
 *   (c) stop and target in the same bar → stop wins
 *   (d) entry gaps beyond the stop → skipped
 *   (e) R:R gate uses real entry price, not signal close
 *   (f) signal with null target → no trade
 *   (g) in-sample signal within 40 bars of split → purged (no trade exits >= splitDate)
 *   (h) one open trade per symbol and direction
 *   (i) control group never includes a bar with score >= 45
 *   (j) week-block bootstrap is deterministic for fixed seed and interval contains mean
 *   (k) stale symbol is excluded and reported
 *   (l) verdict function returns each of its three outcomes
 *   (Gate 8) --sample OOS and --sample BOTH are refused
 */

'use strict';

const fs           = require('fs');
const path         = require('path');
const { execFileSync } = require('child_process');

let passed = 0;
let failed = 0;

function assert(cond, label) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}`);
    failed++;
  }
}

function approxEq(a, b, tol = 1e-6) {
  return Math.abs(a - b) <= tol;
}

const config = require('../config');
const { simulateExit, computeR } = require('../backtest/swing-backtester');
const { simulateReversalTrades, isStale } = require('../backtest/reversal-trades');
const {
  summarizeTrades,
  weekBlockBootstrapMeanR,
  weekBlockBootstrapDiff,
  computeVerdict,
} = require('../backtest/trade-stats');

// Helper: generate `n` daily candles starting 2022-01-01
function makeDaily(n, priceFn) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = priceFn ? priceFn(i) : 1000;
    const d = new Date(Date.UTC(2022, 0, 1 + i)).toISOString().slice(0, 10);
    out.push({
      date: d,
      open: p,
      high: p * 1.005,
      low:  p * 0.995,
      close: p,
      volume: 10000,
    });
  }
  return out;
}

// ── (a), (b), (c): simulateExit + computeR mechanics ──────────────────────────
console.log('\nBlock 1 — Trade simulation mechanics (a, b, c)');
{
  const entry = 100;
  const stop  = 95;   // 1R = 5
  const target = 120; // RR = 4.0
  const costR = (config.SWING_BT_COST_PCT / 100) * entry / (entry - stop);

  // (a) LONG hits target → R ≈ +RR - cost
  const dTarget = [
    { date: '2024-01-01', open: 100, high: 102, low: 98,  close: 101 },
    { date: '2024-01-02', open: 101, high: 121, low: 99,  close: 118 },
    { date: '2024-01-03', open: 118, high: 122, low: 116, close: 119 },
  ];
  const exA = simulateExit({ direction: 'LONG', stopLoss: stop, target }, dTarget, 0, 'TARGET_SL', {});
  const rA  = computeR(entry, stop, exA.exitPrice, 'LONG');
  assert(exA.exitReason === 'TARGET' && exA.exitPrice === 120, '(a) LONG exits at TARGET=120');
  assert(approxEq(rA, 4.0 - costR, 1e-6), `(a) LONG target R = +4.0 - cost (${rA.toFixed(4)})`);

  // (b) LONG hits stop (CLOSE_BASED: closes < stop, exits next open) → ≈ -1 - cost
  const dStop = [
    { date: '2024-01-01', open: 100, high: 102, low: 96,  close: 94 }, // close 94 < 95
    { date: '2024-01-02', open: 95,  high: 96,  low: 93,  close: 94 }, // next open = 95
  ];
  const exB = simulateExit({ direction: 'LONG', stopLoss: stop, target }, dStop, 0, 'TARGET_SL', {});
  const rB  = computeR(entry, stop, exB.exitPrice, 'LONG');
  assert(exB.exitReason === 'STOP' && exB.exitPrice === 95, '(b) LONG close-based stop exits at next open=95');
  assert(approxEq(rB, -1.0 - costR, 1e-6), `(b) LONG stop R = -1.0 - cost (${rB.toFixed(4)})`);

  // (c) stop and target in the same bar → stop wins
  const dBoth = [
    { date: '2024-01-01', open: 100, high: 125, low: 92, close: 93 }, // high>=120 AND close<95
    { date: '2024-01-02', open: 94,  high: 96,  low: 92, close: 95 },
  ];
  const exC = simulateExit({ direction: 'LONG', stopLoss: stop, target }, dBoth, 0, 'TARGET_SL', {});
  assert(exC.exitReason === 'STOP', `(c) same-bar stop + target resolves to STOP (got ${exC.exitReason})`);
}

// ── (d), (e), (f), (g), (h), (i): simulateReversalTrades rules ───────────────
console.log('\nBlock 2 — Runner gates, purge, concurrency & control (d–i)');
{
  // Build a 300-bar oscillating series with a realistic Tide override
  const n = 300;
  const daily = makeDaily(n, i => 1000 + Math.sin(i * 0.18) * 60 + Math.cos(i * 0.05) * 30);

  // Run with Tide='SIDEWAYS' so evaluation starts right at warmup=50
  const res = simulateReversalTrades(daily, {
    symbol: 'SYNTH',
    getTide: () => 'SIDEWAYS',
  });

  // (g) No IS trade exits on or after splitDate
  const oosCount  = Math.floor(daily.length * config.SWING_BT_OOS_FRACTION);
  const oosStart  = daily.length - oosCount;
  const splitDate = daily[oosStart].date;

  const allTrades = [...res.signalTrades, ...res.controlTrades];
  assert(allTrades.length > 0, `synthetic series produced trades (sig=${res.signalTrades.length}, ctrl=${res.controlTrades.length})`);
  assert(allTrades.every(t => t.signalDate < splitDate), '(g) all trades have signalDate < splitDate');
  assert(allTrades.every(t => t.exitDate < splitDate), '(g) no IS trade has exitDate >= splitDate');

  // Verify explicitly that a signal within 40 bars of split is purged
  // Construct a custom series where bar oosStart - 10 has a strong signal
  const purgeDaily = makeDaily(300, i => 1000 + Math.sin(i * 0.15) * 50);
  // Make bars [205..209] drop then spike at 209 (oosStart=210, so entryBar=210 >= oosStart)
  // Also bar 190 has entryBar=191, 191+40=231 >= 210 → must be purged
  const pRes = simulateReversalTrades(purgeDaily, { symbol: 'PURGE', getTide: () => 'SIDEWAYS' });
  const pAll = [...pRes.signalTrades, ...pRes.controlTrades];
  const pSplit = purgeDaily[210].date;
  const dateIdx = new Map(purgeDaily.map((c, idx) => [c.date, idx]));
  const maxEntryIdx = pAll.reduce((mx, t) => Math.max(mx, dateIdx.get(t.entryDate)), -1);
  assert(maxEntryIdx + config.SWING_BT_MAX_HOLD_DAYS < 210,
    `(g) latest entryBar (${maxEntryIdx}) + ${config.SWING_BT_MAX_HOLD_DAYS} < oosStart (210)`);
  assert(pAll.every(t => t.exitDate < pSplit), '(g) purged run has zero exits >= splitDate');

  // (h) One open trade per symbol and direction
  function checkNoOverlap(trades) {
    for (const dir of ['LONG', 'SHORT']) {
      const sub = trades.filter(t => t.direction === dir);
      for (let k = 1; k < sub.length; k++) {
        if (sub[k].signalDate < sub[k - 1].exitDate) return false;
      }
    }
    return true;
  }
  assert(checkNoOverlap(res.signalTrades), '(h) SIGNAL trades have at most 1 open per direction');
  assert(checkNoOverlap(res.controlTrades), '(h) CONTROL trades have at most 1 open per direction');

  // (i) Control group never includes score >= 45
  assert(res.controlTrades.every(t => t.score < 45), '(i) CONTROL group contains no bar with score >= 45');
  assert(res.signalTrades.every(t => t.score >= 45), '(i) SIGNAL group contains only bars with score >= 45');

  // (f) & (e) & (d): verify realRR > SWING_MIN_RR and entry not beyond stop and target != null
  assert(allTrades.every(t => t.target !== null && t.realRR > config.SWING_MIN_RR),
    '(e, f) every entered trade has non-null target and realRR > SWING_MIN_RR');
  assert(allTrades.every(t => t.direction === 'LONG' ? t.entryPrice > t.stopLoss : t.entryPrice < t.stopLoss),
    '(d) no entered trade has entry beyond stop');
}

// Specific targeted checks for (d) gap beyond stop, (e) gate uses real entry, (f) null target
console.log('\nBlock 3 — Targeted gap / real-entry gate / null-target checks (d, e, f)');
{
  // Build a series where bar 150 triggers a strong BULL signal (at support, RSI oversold, hammer, etc.)
  // with close=900, sl=890, target=940 (at close: RR = (940-900)/(900-890) = 4.0 > 3).
  // Case (d): next bar opens at 885 (< sl=890) → skipped!
  // Case (e): next bar opens at 915 (> close=900) → realRR = (940-915)/(915-890) = 25/25 = 1.0 <= 3 → gate removes it!
  // Case (f): spike above bb-upper so target is null → skipped!
  const n = 220;
  function makeGapSeries(nextOpen) {
    const arr = makeDaily(n, i => {
      if (i < 140) return 1000 + Math.sin(i * 0.2) * 15;
      if (i < 150) return 1000 - (i - 140) * 10; // drop to 910
      if (i === 150) return 900;                 // signal bar
      if (i === 151) return nextOpen;            // entry bar
      return 920 + (i - 151) * 0.5;
    });
    // Ensure bar 150 has bullish hammer + volume spike
    arr[150] = { ...arr[150], open: 902, high: 904, low: 890, close: 900, volume: 50000 };
    arr[151] = { ...arr[151], open: nextOpen, high: nextOpen + 2, low: nextOpen - 2, close: nextOpen + 1 };
    return arr;
  }

  // Test (d): gap down below stop (open=850) -> no trade entered on bar 151's date
  const gapDown = makeGapSeries(850);
  const resD = simulateReversalTrades(gapDown, { symbol: 'GAPD', getTide: () => 'UP' });
  const entryDate151 = gapDown[151].date;
  const allD = [...resD.signalTrades, ...resD.controlTrades];
  assert(!allD.some(t => t.entryDate === entryDate151), '(d) entry gapping beyond stop is skipped');

  // Test (e): gap up at open=995 (close=900, sl=890, target<=1020) -> realRR drops below 3 -> removed by gate
  const gapUp = makeGapSeries(995);
  const resE = simulateReversalTrades(gapUp, { symbol: 'GAPE', getTide: () => 'UP' });
  const allE = [...resE.signalTrades, ...resE.controlTrades];
  assert(!allE.some(t => t.entryDate === entryDate151), '(e) gate evaluates realRR at next-bar open, not signal close');

  // Test (f): strong upward spike on bar 150 so close > bb-upper and no pivot above → target is null → no LONG trade
  const spikeUp = makeDaily(n, i => i === 150 ? 1300 : 1000 + Math.sin(i * 0.2) * 5);
  const resF = simulateReversalTrades(spikeUp, { symbol: 'NULLT', getTide: () => 'UP' });
  const longAt151 = [...resF.signalTrades, ...resF.controlTrades].filter(
    t => t.direction === 'LONG' && t.entryDate === spikeUp[151].date
  );
  assert(longAt151.length === 0, '(f) signal with null target produces no trade');
}

// ── (j) Week-block bootstrap determinism & coverage ───────────────────────────
console.log('\nBlock 4 — Week-block bootstrap (j)');
{
  // 40 synthetic trades across 20 ISO weeks, positive mean R ~ +0.8
  const synthTrades = Array.from({ length: 40 }, (_, idx) => {
    const dayOffset = Math.floor(idx / 2) * 7; // 2 trades per week
    const d = new Date(Date.UTC(2023, 0, 2 + dayOffset)).toISOString().slice(0, 10);
    return {
      signalDate: d,
      resultR: idx % 3 === 0 ? -1.03 : 1.75,
      holdDays: 5,
      exitReason: idx % 3 === 0 ? 'STOP' : 'TARGET',
    };
  });

  const b1 = weekBlockBootstrapMeanR(synthTrades, { seed: config.SWING_BT_BOOTSTRAP_SEED });
  const b2 = weekBlockBootstrapMeanR(synthTrades, { seed: config.SWING_BT_BOOTSTRAP_SEED });

  assert(b1 !== null && b2 !== null, '(j) bootstrap returns non-null interval');
  assert(b1.lower === b2.lower && b1.upper === b2.upper && b1.mean === b2.mean,
    '(j) week-block bootstrap is deterministic for fixed seed');
  assert(b1.lower <= b1.mean && b1.mean <= b1.upper,
    `(j) bootstrap interval [${b1.lower.toFixed(3)}, ${b1.upper.toFixed(3)}] contains mean (${b1.mean.toFixed(3)})`);

  const sum = summarizeTrades(synthTrades);
  assert(sum.trades === 40 && sum.winRate > 0.6 && sum.winRateCI.lower < sum.winRate,
    '(j) summarizeTrades computes count, winRate and Wilson CI');

  const ctrlTrades = synthTrades.map(t => ({ ...t, resultR: -0.2 }));
  const diffB = weekBlockBootstrapDiff(synthTrades, ctrlTrades, { seed: config.SWING_BT_BOOTSTRAP_SEED });
  assert(diffB !== null && diffB.lower > 0 && diffB.diff > 0,
    `(j) weekBlockBootstrapDiff detects positive diff [${diffB.lower.toFixed(3)}, ${diffB.upper.toFixed(3)}]`);
}

// ── (k) Stale symbol check ────────────────────────────────────────────────────
console.log('\nBlock 5 — Stale symbol exclusion (k)');
{
  const staleCandles = [{ date: '2024-07-05', open: 100, high: 101, low: 99, close: 100, volume: 1000 }];
  const freshCandles = [{ date: '2026-11-25', open: 100, high: 101, low: 99, close: 100, volume: 1000 }];
  const exact10d     = [{ date: '2026-11-18', open: 100, high: 101, low: 99, close: 100, volume: 1000 }];

  assert(isStale(staleCandles, '2026-11-28', 10) === true,  '(k) 2024-07-05 is STALE relative to 2026-11-28');
  assert(isStale(freshCandles, '2026-11-28', 10) === false, '(k) 2026-11-25 is NOT stale relative to 2026-11-28');
  assert(isStale(exact10d,     '2026-11-28', 10) === false, '(k) exactly 10 days old is NOT stale (> 10 required)');
}

// ── (l) Verdict function ──────────────────────────────────────────────────────
console.log('\nBlock 6 — Pre-registered verdict (l)');
{
  const few = new Array(config.SWING_BT_MIN_TRADES - 1).fill({ resultR: 2 });
  const enough = new Array(config.SWING_BT_MIN_TRADES).fill({ resultR: 1 });

  assert(
    computeVerdict({ longSignalTrades: few, longSignalBoot: { lower: 0.5 }, longDiffBoot: { lower: 0.5 } }) === 'NOT ENOUGH TRADES',
    '(l) < SWING_BT_MIN_TRADES → NOT ENOUGH TRADES'
  );
  assert(
    computeVerdict({ longSignalTrades: enough, longSignalBoot: { lower: 0.12 }, longDiffBoot: { lower: 0.05 } }) === 'EDGE FOUND',
    '(l) both lower CIs > 0 → EDGE FOUND'
  );
  assert(
    computeVerdict({ longSignalTrades: enough, longSignalBoot: { lower: 0.12 }, longDiffBoot: { lower: -0.02 } }) === 'NO EVIDENCE OF EDGE',
    '(l) diff lower CI <= 0 → NO EVIDENCE OF EDGE'
  );
  assert(
    computeVerdict({ longSignalTrades: enough, longSignalBoot: { lower: -0.05 }, longDiffBoot: { lower: 0.05 } }) === 'NO EVIDENCE OF EDGE',
    '(l) signal mean R lower CI <= 0 → NO EVIDENCE OF EDGE'
  );
}

// ── Gate 8: --sample OOS and --sample BOTH refused ────────────────────────────
console.log('\nBlock 7 — CLI refuses OOS / BOTH (Gate 8)');
{
  const cliPath = path.join(__dirname, '..', 'reversal-trades.js');
  for (const badSample of ['OOS', 'BOTH']) {
    let refused = false;
    try {
      execFileSync(process.execPath, [cliPath, '--sample', badSample, '--symbols', 'NIFTY'], {
        stdio: 'pipe',
      });
    } catch (err) {
      refused = err.status !== 0;
    }
    assert(refused, `Gate 8: --sample ${badSample} is refused with non-zero exit`);
  }
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(60)}`);
console.log(`Phase 11 tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('\nSome tests FAILED');
  process.exit(1);
} else {
  console.log('All tests passed.');
}
