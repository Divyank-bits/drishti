/**
 * @file orb-optimize.js
 * @description Phase 12 research CLI: tests mechanical exit rules and entry filters for the ORB
 *              setups against the baseline (hold to 15:29), in-sample vs out-of-sample.
 *
 *   IS  : 2022-01-03 → 2024-12-31        OOS : 2025-01-01 → 2026-12-09 (and 2026 alone)
 *   A variant that improves IS profit factor but lowers OOS profit factor is REJECTED.
 *   The "best exit" used with the pruned portfolio is chosen on IS profit factor only.
 *
 * Usage:
 *   node orb-optimize.js                 # cost 4 pts round trip
 *   node orb-optimize.js --cost 8
 */

'use strict';

require('dotenv').config();

const { getStore }    = require('./data/intraday-candles');
const { readDailyCandles } = require('./data/db');
const { runBacktest } = require('./backtest/orb-backtester');
const { summarize }   = require('./backtest/orb-report');
const rules           = require('./backtest/orb-exit-rules');

const argv = process.argv.slice(2);
const getArg = (flag) => { const i = argv.indexOf(flag); return i !== -1 ? argv[i + 1] : null; };

const SYMBOL = (getArg('--symbol') || 'NIFTY').toUpperCase();
const COST   = getArg('--cost') !== null ? Number(getArg('--cost')) : 4;
const SAMPLES = {
  IS:   { from: '2022-01-03', to: '2024-12-31' },
  OOS:  { from: '2025-01-01', to: '2026-12-09' },
  Y2026: { from: '2026-01-01', to: '2026-12-09' },
};

if (!Number.isFinite(COST) || COST < 0) {
  console.error('Invalid --cost');
  process.exit(1);
}

// ── Data ───────────────────────────────────────────────────────────────────

const candles = getStore().getRange(SYMBOL, '1900-01-01', '2999-12-31');
if (!candles.length) {
  console.error(`No intraday candles for ${SYMBOL}. Run: node sync-intraday.js --upstox --symbol ${SYMBOL}`);
  process.exit(1);
}

// Daily closes: official NSE closes from daily_candles, plus the last 1m close for any
// trading date the daily table does not have yet.
const official = new Map(readDailyCandles(SYMBOL, '1900-01-01', '2999-12-31').map((d) => [d.date, d.close]));
const last1m = new Map(candles.map((c) => [c.ts.slice(0, 10), c.close])); // later candles overwrite → day's last close
const dailyDates = [...new Set([...official.keys(), ...last1m.keys()])].sort();
const filledFrom1m = dailyDates.filter((d) => !official.has(d)).length;
const dailyCloses = dailyDates.map((date) => ({ date, close: official.has(date) ? official.get(date) : last1m.get(date) }));
const prevEma20 = rules.prevDailyEma(dailyCloses, 20);
const ema5 = rules.build5mEma(candles, 9);

// ── Variants ───────────────────────────────────────────────────────────────

const EXITS = [
  { id: 'BASE',  label: 'Baseline (hold to 15:29)',     rule: null },
  { id: '1a',    label: '1a Giveback 50% after +0.75R', rule: rules.giveback({ activateR: 0.75, givebackPct: 0.5 }) },
  { id: '1b',    label: '1b Giveback 50% after +50pts', rule: rules.giveback({ activatePts: 50, givebackPct: 0.5 }) },
  { id: '2',     label: '2  5m EMA9 trail after +0.5R', rule: rules.emaTrail({ activateR: 0.5, ema5 }) },
  { id: '3a',    label: '3a Breakeven+4 after +0.75R',  rule: rules.breakeven({ activateR: 0.75, offsetPts: 4 }) },
  { id: '3b',    label: '3b Breakeven+4 after +1.0R',   rule: rules.breakeven({ activateR: 1.0, offsetPts: 4 }) },
  { id: '4a',    label: '4a Target 1.0R',               rule: rules.target({ r: 1.0 }) },
  { id: '4b',    label: '4b Target 1.5R',               rule: rules.target({ r: 1.5 }) },
  { id: '4c',    label: '4c Target 2.0R',               rule: rules.target({ r: 2.0 }) },
];

const trendOk = (t) => {
  const ema = prevEma20.get(t.date);
  if (ema === undefined) return false;
  return t.direction === 'LONG' ? t.dayOpen > ema : t.dayOpen < ema;
};
// Pruning chosen from full-period breakdowns → its OOS result is NOT a clean out-of-sample test.
const pruned = (t) =>
  (t.setup === 'A' && t.direction === 'LONG') ||
  (t.setup === 'B' && t.rangePct > 0.25 && t.rangePct <= 0.5) ||
  (t.setup === 'C' && t.rangePct <= 0.25);

const inSample = (t, s) => t.date >= s.from && t.date <= s.to;

function evaluate(trades) {
  const out = {};
  for (const [k, s] of Object.entries(SAMPLES)) out[k] = summarize(trades.filter((t) => inSample(t, s)));
  return out;
}

// ── Run ────────────────────────────────────────────────────────────────────

const t0 = Date.now();
const tradesByExit = {};
for (const e of EXITS) {
  tradesByExit[e.id] = runBacktest(candles, { costPoints: COST, exitRule: e.rule }).trades;
}

const results = EXITS.map((e) => ({ ...e, kind: 'exit', stats: evaluate(tradesByExit[e.id]) }));

// Best exit rule from experiments 1–4, chosen on IS profit factor only
const candidates = results.filter((r) => r.id !== 'BASE');
const bestExit = candidates.reduce((a, b) => (b.stats.IS.profitFactor > a.stats.IS.profitFactor ? b : a));

results.push({
  id: '5', label: '5  Daily EMA20 trend filter', kind: 'filter',
  stats: evaluate(tradesByExit.BASE.filter(trendOk)),
});
results.push({
  id: '6a', label: '6a Pruned* (baseline exits)', kind: 'pruned',
  stats: evaluate(tradesByExit.BASE.filter(pruned)),
});
results.push({
  id: '6b', label: `6b Pruned* + ${bestExit.id} (IS-best exit)`, kind: 'pruned',
  stats: evaluate(tradesByExit[bestExit.id].filter(pruned)),
});

const base = results.find((r) => r.id === 'BASE').stats;

function verdict(r) {
  if (r.id === 'BASE') return 'BASELINE';
  const isUp  = r.stats.IS.profitFactor > base.IS.profitFactor;
  const oosUp = r.stats.OOS.profitFactor > base.OOS.profitFactor;
  if (isUp && oosUp)  return 'PASS';
  if (isUp && !oosUp) return 'REJECT (IS↑ OOS↓)';
  if (!isUp && oosUp) return 'NO (IS↓, OOS↑)';
  return 'WORSE';
}

// ── Output ─────────────────────────────────────────────────────────────────

const f = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const LABEL_W = 34;

function cells(s) {
  return [
    String(s.trades).padStart(6),
    pct(s.winRate).padStart(6),
    f(s.netPts).padStart(8),
    f(s.profitFactor, 2).padStart(5),
    f(s.expectancyR, 2).padStart(6),
    f(s.maxDrawdownPts).padStart(7),
    String(s.maxConsecLosses ?? '—').padStart(4),
  ].join(' ');
}
const CELL_HEAD = ['Trades', 'Win%', 'NetPts', 'PF', 'Exp R', 'MaxDD', 'MCL'];
const cellHead = () => [
  CELL_HEAD[0].padStart(6), CELL_HEAD[1].padStart(6), CELL_HEAD[2].padStart(8), CELL_HEAD[3].padStart(5),
  CELL_HEAD[4].padStart(6), CELL_HEAD[5].padStart(7), CELL_HEAD[6].padStart(4),
].join(' ');

const ranked = [...results].sort((a, b) =>
  (b.stats.OOS.profitFactor ?? -1) - (a.stats.OOS.profitFactor ?? -1) ||
  (a.stats.OOS.maxDrawdownPts ?? 0) - (b.stats.OOS.maxDrawdownPts ?? 0));

const W = 4 + LABEL_W + 2 * 47 + 6 + 20;
console.log(`\n${'═'.repeat(W)}`);
console.log(`  ORB exit-rule & filter study — ${SYMBOL} 1m spot, cost ${COST} pts round trip, fills at next open (targets: limit)`);
console.log(`  IS ${SAMPLES.IS.from} → ${SAMPLES.IS.to}   OOS ${SAMPLES.OOS.from} → ${SAMPLES.OOS.to}   ` +
            `(${((Date.now() - t0) / 1000).toFixed(1)} s, ${filledFrom1m} daily closes taken from 1m data)`);
console.log('═'.repeat(W));
console.log(`\n  Ranked by OOS profit factor, then lowest OOS max drawdown — all setups A+B+C unless marked`);
console.log(`  ${'#'.padStart(2)} ${'Variant'.padEnd(LABEL_W)}  ${'IN-SAMPLE 2022–2024'.padEnd(47)}  │ ${'OUT-OF-SAMPLE 2025–2026'.padEnd(47)} │ Verdict`);
console.log(`  ${''.padStart(2)} ${''.padEnd(LABEL_W)}  ${cellHead()}  │ ${cellHead()} │`);
ranked.forEach((r, i) => {
  console.log(`  ${String(i + 1).padStart(2)} ${r.label.padEnd(LABEL_W)}  ${cells(r.stats.IS)}  │ ${cells(r.stats.OOS)} │ ${verdict(r)}`);
});

console.log(`\n  2026 alone (${SAMPLES.Y2026.from} → ${SAMPLES.Y2026.to}), same order`);
console.log(`  ${''.padStart(2)} ${'Variant'.padEnd(LABEL_W)}  ${cellHead()}   Δ Net vs baseline`);
ranked.forEach((r, i) => {
  const d = (r.stats.Y2026.netPts ?? 0) - (base.Y2026.netPts ?? 0);
  console.log(`  ${String(i + 1).padStart(2)} ${r.label.padEnd(LABEL_W)}  ${cells(r.stats.Y2026)}   ${r.id === 'BASE' ? '' : (d >= 0 ? '+' : '') + d.toFixed(1)}`);
});

// Per-setup view of the exit rules
console.log('\n  Exit rules by setup — profit factor IS → OOS (net points OOS)');
console.log(`  ${'Variant'.padEnd(LABEL_W)}  ${['Setup A', 'Setup B', 'Setup C'].map((s) => s.padEnd(26)).join('')}`);
for (const e of EXITS) {
  const row = ['A', 'B', 'C'].map((id) => {
    const tr = tradesByExit[e.id].filter((t) => t.setup === id);
    const is  = summarize(tr.filter((t) => inSample(t, SAMPLES.IS)));
    const oos = summarize(tr.filter((t) => inSample(t, SAMPLES.OOS)));
    return `${f(is.profitFactor, 2)} → ${f(oos.profitFactor, 2)} (${f(oos.netPts, 0)})`.padEnd(26);
  }).join('');
  console.log(`  ${e.label.padEnd(LABEL_W)}  ${row}`);
}

// Evidence behind the pruning, split by sample
console.log('\n  Pruning evidence (baseline exits) — does each cut hold in-sample on its own?');
console.log(`  ${'Group'.padEnd(LABEL_W)}  ${'IS: Trades  Net    PF'.padEnd(26)}${'OOS: Trades  Net    PF'.padEnd(26)}`);
const groups = [
  ['A Long',               (t) => t.setup === 'A' && t.direction === 'LONG'],
  ['A Short (cut)',        (t) => t.setup === 'A' && t.direction === 'SHORT'],
  ['B range 0.25–0.50%',   (t) => t.setup === 'B' && t.rangePct > 0.25],
  ['B range ≤ 0.25% (cut)', (t) => t.setup === 'B' && t.rangePct <= 0.25],
  ['C range ≤ 0.25%',      (t) => t.setup === 'C' && t.rangePct <= 0.25],
  ['C range > 0.25% (cut)', (t) => t.setup === 'C' && t.rangePct > 0.25],
];
for (const [label, fn] of groups) {
  const tr = tradesByExit.BASE.filter(fn);
  const is  = summarize(tr.filter((t) => inSample(t, SAMPLES.IS)));
  const oos = summarize(tr.filter((t) => inSample(t, SAMPLES.OOS)));
  const c = (s) => `${String(s.trades).padStart(6)} ${f(s.netPts, 0).padStart(7)} ${f(s.profitFactor, 2).padStart(5)}`.padEnd(26);
  console.log(`  ${label.padEnd(LABEL_W)}  ${c(is)}${c(oos)}`);
}

console.log(`\n  Best exit from 1–4 by IS profit factor: ${bestExit.label.trim()}`);
console.log('  Verdict compares profit factor with the baseline: PASS = better in both samples;');
console.log('  REJECT = better in-sample but worse out-of-sample; NO = only OOS better (choosing it would use OOS data).');
console.log('  * Pruned rules were picked from 2022–2026 breakdowns, so their OOS numbers are NOT a clean test.');
console.log('  Profit is measured on 1m closes; close-based exits fill at the next open; MCL = max consecutive losses.\n');
