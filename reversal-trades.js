/**
 * @file reversal-trades.js
 * @description Phase 11 CLI: simulate reversal-confluence signals as SMM trades
 *              (in-sample only) with a sub-threshold CONTROL group, week-block
 *              bootstrap intervals, and pre-registered verdict.
 *
 * Usage:
 *   node reversal-trades.js --sample IS --symbols ALL
 *   npm run reversal:trades -- --sample IS --symbols NIFTY,BANKNIFTY
 */

'use strict';

require('dotenv').config();

const config = require('./config');
const { get } = require('./data/daily-candles');
const { REVERSAL_MODEL_VERSION } = require('./analysis/reversal-confluence');
const { SIGNAL_THRESHOLD } = require('./analysis/reversal-runner');
const { simulateReversalTrades, writeTradesNdjson, isStale } = require('./backtest/reversal-trades');
const {
  summarizeTrades,
  weekBlockBootstrapMeanR,
  weekBlockBootstrapDiff,
  computeVerdict,
} = require('./backtest/trade-stats');

// ── CLI args ──────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function getArg(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : null;
}

const sample = (getArg('--sample') || 'IS').toUpperCase();
const symArg = getArg('--symbols') || 'ALL';

if (sample === 'OOS' || sample === 'BOTH') {
  console.error(`\n[Refused] --sample ${sample} is not run in Phase 11 (in-sample only). Use --sample IS.\n`);
  process.exit(1);
}
if (sample !== 'IS') {
  console.error(`\nUnknown --sample "${sample}". Only --sample IS is accepted.\n`);
  process.exit(1);
}

// ALL_SYMS from reversal-backtest.js plus WIPRO
const ALL_SYMS = [
  'NIFTY', 'BANKNIFTY', 'FINNIFTY', 'NIFTYIT',
  'HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','BAJFINANCE','BAJAJFINSV',
  'HDFCLIFE','SBILIFE','SHRIRAMFIN','JIOFIN','TCS','INFY','HCLTECH','TECHM','WIPRO',
  'RELIANCE','ONGC','NTPC','POWERGRID','COALINDIA','MARUTI','M&M','BAJAJ-AUTO',
  'EICHERMOT','TMPV','SUNPHARMA','DRREDDY','CIPLA','APOLLOHOSP','MAXHEALTH',
  'HINDUNILVR','ITC','NESTLEIND','TATACONSUM','TITAN','TRENT','TATASTEEL',
  'JSWSTEEL','HINDALCO','ULTRACEMCO','GRASIM','LT','BEL','ADANIPORTS',
  'BHARTIARTL','INDIGO','ADANIENT','ASIANPAINT','ETERNAL','BSE',
];

const symbols = symArg === 'ALL'
  ? ALL_SYMS
  : symArg.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);

// ── Formatting helpers ────────────────────────────────────────────────────────

function fmtPct(v) {
  return v === null || v === undefined ? '  —  ' : `${(v * 100).toFixed(1).padStart(5)}%`;
}
function fmtR(v) {
  if (v === null || v === undefined) return '   —  ';
  return `${v >= 0 ? '+' : ''}${v.toFixed(3)}R`;
}
function fmtCI(ci, isPct = false) {
  if (!ci) return '—';
  if (isPct) return `[${(ci.lower * 100).toFixed(1)}%, ${(ci.upper * 100).toFixed(1)}%]`;
  return `[${ci.lower >= 0 ? '+' : ''}${ci.lower.toFixed(3)}R, ${ci.upper >= 0 ? '+' : ''}${ci.upper.toFixed(3)}R]`;
}

function printGroupStats(label, trades, boot) {
  const s = summarizeTrades(trades);
  const pf = s.profitFactor === null ? '—'
    : s.profitFactor === Infinity ? '∞' : s.profitFactor.toFixed(2);
  console.log(`  ${label}`);
  console.log(`    Trades       : ${s.trades}  (wins=${s.wins})`);
  console.log(`    Win rate     : ${fmtPct(s.winRate)}  Wilson 95% CI ${fmtCI(s.winRateCI, true)}`);
  console.log(`    Mean R       : ${fmtR(s.meanR)}  Week-boot 95% CI ${fmtCI(boot)}${boot ? `  (${boot.weeks} wks)` : ''}`);
  console.log(`    Median R     : ${fmtR(s.medianR)}`);
  console.log(`    Avg Win / Loss: ${fmtR(s.avgWinR)} / ${fmtR(s.avgLossR)}`);
  console.log(`    Profit Factor: ${pf}   Avg Hold: ${s.avgHoldDays !== null ? s.avgHoldDays.toFixed(1) + 'd' : '—'}`);
  console.log(`    Exit mix     : TARGET=${s.exitMix.TARGET}  STOP=${s.exitMix.STOP}  TIME_STOP=${s.exitMix.TIME_STOP}  END_OF_DATA=${s.exitMix.END_OF_DATA}`);
}

function printScoreBuckets(trades) {
  const buckets = [
    { label: '45–54', min: 45, max: 54 },
    { label: '55–64', min: 55, max: 64 },
    { label: '65+',   min: 65, max: 999 },
  ];
  console.log('  SIGNAL Score-bucket breakdown:');
  console.log('    Bucket   Trades  WinRate  Mean R');
  console.log('    ──────   ──────  ───────  ───────');
  for (const b of buckets) {
    const sub = trades.filter(t => t.score >= b.min && t.score <= b.max);
    const s   = summarizeTrades(sub);
    console.log(`    ${b.label.padEnd(7)}  ${String(s.trades).padStart(6)}  ${fmtPct(s.winRate)}   ${fmtR(s.meanR)}`);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

const today = new Date().toISOString().slice(0, 10);

console.log('\n══════════════════════════════════════════════════════════════════════════');
console.log('  PHASE 11 — REVERSAL SIGNALS AS SMM TRADES (IN-SAMPLE ONLY)');
console.log('══════════════════════════════════════════════════════════════════════════');
console.log('  Assumptions (fixed before viewing results):');
console.log(`    Model / Threshold : REVERSAL_MODEL_VERSION=${REVERSAL_MODEL_VERSION}, score >= ${SIGNAL_THRESHOLD}`);
console.log('    Entry rule        : Next bar open (bar i + 1); skip if entry beyond stop');
console.log(`    Stop mode         : ${config.SWING_BT_STOP_MODE} (exit next open on close beyond SL)`);
console.log(`    Time stop         : ${config.SWING_BT_MAX_HOLD_DAYS} trading days`);
console.log(`    Cost model        : ${config.SWING_BT_COST_PCT.toFixed(2)}% round-trip of entry (deducted in R)`);
console.log(`    R:R gate          : realRR > ${config.SWING_MIN_RR} at next-bar open`);
console.log(`    Concurrency       : 1 open trade per symbol & direction`);
console.log(`    IS/OOS purge      : entryBar + ${config.SWING_BT_MAX_HOLD_DAYS} < oosStart (OOS fraction=${config.SWING_BT_OOS_FRACTION})`);
console.log(`    Bootstrap         : 2,000 week-block resamples, seed=${config.SWING_BT_BOOTSTRAP_SEED}`);
console.log(`    Universe          : ${symbols.length} symbols  (as of ${today})`);
console.log('──────────────────────────────────────────────────────────────────────────\n');

const allSignalTrades  = [];
const allControlTrades = [];

let totalSignals = 0;
let totalGateRemoved = 0;
let totalPurged = 0;
let activeSymbols = 0;
let staleCount = 0;
let noDataCount = 0;

for (const sym of symbols) {
  const daily = get(sym, '2000-01-01', today);
  if (!daily || daily.length === 0) {
    noDataCount++;
    console.log(`  ${sym.padEnd(12)} NO DATA`);
    continue;
  }

  if (isStale(daily, today, 10)) {
    staleCount++;
    const lastDate = daily[daily.length - 1].date;
    console.log(`  ${sym.padEnd(12)} ⚠ STALE (rows=${daily.length}, last=${lastDate} > 10d old) — EXCLUDED`);
    continue;
  }

  const res = simulateReversalTrades(daily, { symbol: sym });
  activeSymbols++;
  totalSignals     += res.signals;
  totalGateRemoved += res.rrGateRemoved;
  totalPurged      += res.purged;

  allSignalTrades.push(...res.signalTrades);
  allControlTrades.push(...res.controlTrades);

  const sLong  = res.signalTrades.filter(t => t.direction === 'LONG').length;
  const sShort = res.signalTrades.filter(t => t.direction === 'SHORT').length;
  const cCount = res.controlTrades.length;

  console.log(
    `  ${sym.padEnd(12)} rows=${String(res.totalRows).padStart(4)} ` +
    `[${res.firstDate}..${res.lastDate}] eval=${String(res.barsEvaluated).padStart(4)} ` +
    `sigs=${String(res.signals).padStart(3)} gateDrop=${String(res.rrGateRemoved).padStart(3)} ` +
    `purged=${String(res.purged).padStart(2)} trades=${String(res.signalTrades.length).padStart(2)} ` +
    `(L=${sLong}/S=${sShort}) ctrl=${String(cCount).padStart(3)}`
  );
}

const ndjsonPath = writeTradesNdjson([...allSignalTrades, ...allControlTrades]);

console.log('\n──────────────────────────────────────────────────────────────────────────');
console.log(`  Active symbols: ${activeSymbols}  |  Stale excluded: ${staleCount}  |  No data: ${noDataCount}`);
console.log(`  Signal attempts: ${totalSignals}  |  Removed by R:R>${config.SWING_MIN_RR} gate: ${totalGateRemoved}  |  Purged at IS/OOS: ${totalPurged}`);
console.log(`  NDJSON written : ${ndjsonPath}`);
console.log('══════════════════════════════════════════════════════════════════════════\n');

// ── Pooled LONG ───────────────────────────────────────────────────────────────

const longSignal  = allSignalTrades.filter(t => t.direction === 'LONG');
const longControl = allControlTrades.filter(t => t.direction === 'LONG');
const longSigBoot  = weekBlockBootstrapMeanR(longSignal);
const longCtrlBoot = weekBlockBootstrapMeanR(longControl);
const longDiffBoot = weekBlockBootstrapDiff(longSignal, longControl);

console.log('── POOLED LONG ───────────────────────────────────────────────────────────');
printGroupStats('SIGNAL (score >= 45)', longSignal, longSigBoot);
console.log('');
printGroupStats('CONTROL (score < 45, same gate)', longControl, longCtrlBoot);
console.log('');
console.log(`  Difference (SIGNAL − CONTROL) mean R: ${longDiffBoot ? `${fmtR(longDiffBoot.diff)}  Week-boot 95% CI ${fmtCI(longDiffBoot)}` : '—'}`);
console.log('');
printScoreBuckets(longSignal);
console.log('');

// ── Pooled SHORT (needs futures) ──────────────────────────────────────────────

const shortSignal  = allSignalTrades.filter(t => t.direction === 'SHORT');
const shortControl = allControlTrades.filter(t => t.direction === 'SHORT');
const shortSigBoot  = weekBlockBootstrapMeanR(shortSignal);
const shortCtrlBoot = weekBlockBootstrapMeanR(shortControl);
const shortDiffBoot = weekBlockBootstrapDiff(shortSignal, shortControl);

console.log('── POOLED SHORT (needs futures) ──────────────────────────────────────────');
printGroupStats('SIGNAL (score >= 45)', shortSignal, shortSigBoot);
console.log('');
printGroupStats('CONTROL (score < 45, same gate)', shortControl, shortCtrlBoot);
console.log('');
console.log(`  Difference (SIGNAL − CONTROL) mean R: ${shortDiffBoot ? `${fmtR(shortDiffBoot.diff)}  Week-boot 95% CI ${fmtCI(shortDiffBoot)}` : '—'}`);
console.log('');
printScoreBuckets(shortSignal);
console.log('');

// ── Pre-registered Verdict ────────────────────────────────────────────────────

const verdict = computeVerdict({
  longSignalTrades: longSignal,
  longSignalBoot:   longSigBoot,
  longDiffBoot:     longDiffBoot,
});

console.log('══════════════════════════════════════════════════════════════════════════');
console.log(`  VERDICT (pre-registered LONG rule): ${verdict}`);
console.log('══════════════════════════════════════════════════════════════════════════\n');
