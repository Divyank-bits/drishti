/**
 * @file reversal-backtest.js
 * @description Phase 10 CLI: pool reversal-confluence backtests across symbols
 *              and print hit rate vs base rate, edge, score-bucket table.
 *
 * Usage:
 *   node reversal-backtest.js --tf weekly --sample IS --symbols ALL
 *   node reversal-backtest.js --tf monthly --symbols NIFTY,RELIANCE,HDFCBANK
 *   npm run reversal:backtest -- --tf weekly --sample IS --symbols ALL
 *
 * --tf       weekly|monthly|yearly          (default: weekly)
 * --sample   IS|OOS|BOTH                    (default: IS)
 * --symbols  ALL|A,B,C                      (default: ALL)
 */

'use strict';

require('dotenv').config();
const path = require('path');
const fs   = require('fs');
const { get } = require('./data/daily-candles');
const { backtestSeries, TF_CONFIG } = require('./analysis/reversal-runner');
const { REVERSAL_MODEL_VERSION }    = require('./analysis/reversal-confluence');
const config = require('./config');

// ── CLI args ──────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function getArg(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : null;
}

const tf       = getArg('--tf')      || 'weekly';
const sample   = (getArg('--sample') || 'IS').toUpperCase();
const symArg   = getArg('--symbols') || 'ALL';

if (!TF_CONFIG[tf]) {
  console.error(`Unknown --tf "${tf}". Use: weekly, monthly, yearly`);
  process.exit(1);
}
if (!['IS', 'OOS', 'BOTH'].includes(sample)) {
  console.error(`Unknown --sample "${sample}". Use: IS, OOS, BOTH`);
  process.exit(1);
}

// Symbol universe
const ALL_SYMS = [
  'NIFTY', 'BANKNIFTY', 'FINNIFTY', 'NIFTYIT',
  'HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','BAJFINANCE','BAJAJFINSV',
  'HDFCLIFE','SBILIFE','SHRIRAMFIN','JIOFIN','TCS','INFY','HCLTECH','TECHM',
  'RELIANCE','ONGC','NTPC','POWERGRID','COALINDIA','MARUTI','M&M','BAJAJ-AUTO',
  'EICHERMOT','TMPV','SUNPHARMA','DRREDDY','CIPLA','APOLLOHOSP','MAXHEALTH',
  'HINDUNILVR','ITC','NESTLEIND','TATACONSUM','TITAN','TRENT','TATASTEEL',
  'JSWSTEEL','HINDALCO','ULTRACEMCO','GRASIM','LT','BEL','ADANIPORTS',
  'BHARTIARTL','INDIGO','ADANIENT','ASIANPAINT','ETERNAL','BSE',
];

const symbols = symArg === 'ALL' ? ALL_SYMS : symArg.split(',').map(s => s.trim().toUpperCase());

// ── OOS log path ──────────────────────────────────────────────────────────────

const oosLogPath = path.join(__dirname, 'backtest-results', 'reversal-oos-views.ndjson');

function appendOosLog(sym, result) {
  fs.mkdirSync(path.dirname(oosLogPath), { recursive: true });
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    symbol: sym,
    tf,
    sample,
    modelVersion: REVERSAL_MODEL_VERSION,
    bull: result.bull.dedup,
    bear: result.bear.dedup,
  }) + '\n';
  fs.appendFileSync(oosLogPath, entry, 'utf8');
}

if (sample !== 'IS') {
  // Print prior OOS views
  if (fs.existsSync(oosLogPath)) {
    console.log('\n── Prior OOS views ──────────────────────────────────────────');
    const lines = fs.readFileSync(oosLogPath, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        console.log(`${e.ts.slice(0,19)}  ${e.symbol}/${e.tf}  sample=${e.sample}  model=${e.modelVersion}`);
      } catch {}
    }
    console.log('─────────────────────────────────────────────────────────────\n');
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function pct(v) { return v === null ? '   —  ' : `${(v * 100).toFixed(1).padStart(5)}%`; }
function edge(v) { return v === null ? '   —  ' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1).padStart(5)}%`; }
function fmt(n) { return String(n).padStart(5); }

// ── Pool results ──────────────────────────────────────────────────────────────

const cfg = TF_CONFIG[tf];
const to   = new Date().toISOString().slice(0, 10);
const from = (() => {
  const d = new Date(); d.setFullYear(d.getFullYear() - cfg.histYears);
  return d.toISOString().slice(0, 10);
})();

console.log(`\nReversal Backtest — ${tf.toUpperCase()}  sample=${sample}  model=${REVERSAL_MODEL_VERSION}`);
console.log(`${cfg.candleLabel} · outcome ≥1% in ${cfg.fwdLabel} · symbols: ${symbols.length}`);
console.log('─────────────────────────────────────────────────────────────────────\n');

let poolBull = [], poolBear = [];
let skipped = 0;

for (const sym of symbols) {
  const daily = get(sym, from, to);
  if (daily.length < 50) { skipped++; continue; }

  let result;
  if (sample === 'BOTH') {
    // Run IS and OOS and merge
    const isR  = backtestSeries(daily, tf, { sample: 'IS' });
    const oosR = backtestSeries(daily, tf, { sample: 'OOS' });
    if (isR.error || oosR.error) { skipped++; continue; }
    result = { bull: { dedup: { signals: isR.bull.dedup.signals + oosR.bull.dedup.signals } },
               bear: { dedup: { signals: isR.bear.dedup.signals + oosR.bear.dedup.signals } } };
    poolBull.push(...isR.signals.filter(s => s.dir === 'BULL'), ...oosR.signals.filter(s => s.dir === 'BULL'));
    poolBear.push(...isR.signals.filter(s => s.dir === 'BEAR'), ...oosR.signals.filter(s => s.dir === 'BEAR'));
    if (sample !== 'IS') appendOosLog(sym, oosR);
    continue;
  }

  result = backtestSeries(daily, tf, { sample });
  if (result.error) { skipped++; continue; }

  const bullSigs = result.signals.filter(s => s.dir === 'BULL');
  const bearSigs = result.signals.filter(s => s.dir === 'BEAR');
  poolBull.push(...bullSigs);
  poolBear.push(...bearSigs);

  if (sample !== 'IS') appendOosLog(sym, result);

  // Per-symbol brief
  const bd = result.bull.dedup, brd = result.bear.dedup;
  if (bd.signals > 0 || brd.signals > 0) {
    console.log(`  ${sym.padEnd(12)} bull: ${fmt(bd.signals)} sigs  hit=${pct(bd.hitRate)}  edge=${edge(bd.edge)}${bd.lowSample?' ⚠':''}  |  bear: ${fmt(brd.signals)} sigs  hit=${pct(brd.hitRate)}  edge=${edge(brd.edge)}${brd.lowSample?' ⚠':''}`);
  }
}

console.log(`\n  (Skipped ${skipped} symbols with insufficient data)\n`);

// ── Pool stats ────────────────────────────────────────────────────────────────

function poolStats(sigs, dir) {
  const withOutcome = sigs.filter(s => s.pctMove !== null);
  const hits        = withOutcome.filter(s => s.correct);
  const hitRate     = withOutcome.length > 0 ? hits.length / withOutcome.length : null;

  // base rate: how many bars in the full pool had a 1% move in this direction
  // We approximate from withOutcome bars themselves (all bars have forward outcome)
  const baseHits = withOutcome.filter(s =>
    dir === 'BULL' ? s.pctMove >= 1.0 : s.pctMove <= -1.0
  );
  const baseRate = withOutcome.length > 0 ? baseHits.length / withOutcome.length : null;
  const edgeVal  = hitRate !== null && baseRate !== null ? hitRate - baseRate : null;
  const avgMove  = withOutcome.length > 0
    ? withOutcome.reduce((sum, s) => sum + (dir === 'BULL' ? s.pctMove : -s.pctMove), 0) / withOutcome.length
    : null;

  return { signals: sigs.length, withOutcome: withOutcome.length, hits: hits.length,
           hitRate, baseRate, edge: edgeVal, avgDirectionalMove: avgMove,
           lowSample: sigs.length < config.SWING_BT_MIN_TRADES };
}

const BUCKETS = [
  { label: '45–54', min: 45, max: 54 },
  { label: '55–64', min: 55, max: 64 },
  { label: '65–79', min: 65, max: 79 },
  { label: '80+',   min: 80, max: 999 },
];

function bucketStats(sigs) {
  return BUCKETS.map(b => {
    const inBucket = sigs.filter(s => s.score >= b.min && s.score <= b.max && s.pctMove !== null);
    const hits     = inBucket.filter(s => s.correct);
    const hitRate  = inBucket.length > 0 ? hits.length / inBucket.length : null;
    const avgMove  = inBucket.length > 0
      ? inBucket.reduce((sum, s) => sum + (s.dir === 'BULL' ? s.pctMove : -s.pctMove), 0) / inBucket.length
      : null;
    return { bucket: b.label, count: inBucket.length, hitRate, avgDirectionalMove: avgMove };
  });
}

const bullPool = poolStats(poolBull, 'BULL');
const bearPool = poolStats(poolBear, 'BEAR');

console.log('══════════════════════════════════════════════════════════════════════');
console.log('  POOLED RESULTS');
console.log('══════════════════════════════════════════════════════════════════════');
console.log(`  Direction  Signals  HitRate  BaseRate  Edge     AvgMove  LowSample`);
console.log('  ─────────  ───────  ───────  ────────  ───────  ───────  ─────────');
for (const [dir, s] of [['BULL ↑', bullPool], ['BEAR ↓', bearPool]]) {
  console.log(`  ${dir.padEnd(9)}  ${fmt(s.signals)}    ${pct(s.hitRate)}  ${pct(s.baseRate)}   ${edge(s.edge)}  ${s.avgDirectionalMove !== null ? (s.avgDirectionalMove >= 0 ? '+' : '') + s.avgDirectionalMove.toFixed(1).padStart(4) + '%' : '  —  '}  ${s.lowSample ? '⚠ YES' : 'no'}`);
}

console.log('\n  SCORE-BUCKET TABLE (de-dup · pooled)');
console.log('  ─────────────────────────────────────────────────────────────────');
console.log('  Dir    Bucket  Count  HitRate  AvgMove');
console.log('  ─────  ──────  ─────  ───────  ───────');
for (const [dir, sigs] of [['BULL', poolBull], ['BEAR', poolBear]]) {
  for (const b of bucketStats(sigs)) {
    if (b.count === 0) continue;
    console.log(`  ${dir.padEnd(5)}  ${b.bucket.padEnd(6)}  ${fmt(b.count)}    ${pct(b.hitRate)}  ${b.avgDirectionalMove !== null ? (b.avgDirectionalMove >= 0 ? '+' : '') + b.avgDirectionalMove.toFixed(1).padStart(4) + '%' : '  —  '}`);
  }
}

console.log('\n  Verdict:');
function verdict(stats, dir) {
  if (stats.signals < config.SWING_BT_MIN_TRADES) {
    return `  ${dir}: LOW SAMPLE (${stats.signals} signals) — cannot draw conclusions.`;
  }
  if (stats.edge === null) return `  ${dir}: edge unknown (no base rate).`;
  if (stats.edge > 0.05)  return `  ${dir}: EDGE DETECTED — hit rate ${pct(stats.hitRate)} beats base ${pct(stats.baseRate)} by ${edge(stats.edge)}.`;
  if (stats.edge > 0)     return `  ${dir}: MARGINAL edge — ${edge(stats.edge)} above base rate.`;
  return `  ${dir}: NO EDGE — score does not beat the base rate (edge ${edge(stats.edge)}).`;
}
console.log(verdict(bullPool, 'BULL'));
console.log(verdict(bearPool, 'BEAR'));
console.log('');
