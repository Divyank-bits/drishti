/**
 * @file reversal-backtest.js
 * @description Phase 10 CLI: pool reversal-confluence backtests across symbols
 *              and print hit rate vs base rate, Wilson 95% CI, and score-bucket table.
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
const { get }                                              = require('./data/daily-candles');
const { backtestSeries, poolBacktests, TF_CONFIG }        = require('./analysis/reversal-runner');
const { REVERSAL_MODEL_VERSION }                           = require('./analysis/reversal-confluence');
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
    ts: new Date().toISOString(), symbol: sym, tf, sample,
    modelVersion: REVERSAL_MODEL_VERSION,
    bull: result.bull.dedup,
    bear: result.bear.dedup,
  }) + '\n';
  fs.appendFileSync(oosLogPath, entry, 'utf8');
}

if (sample !== 'IS') {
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

// ── Print helpers ─────────────────────────────────────────────────────────────

function pct(v)    { return v === null ? '   —  ' : `${(v * 100).toFixed(1).padStart(5)}%`; }
function edgeFmt(v){ return v === null ? '   —  ' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1).padStart(5)}%`; }
function fmt(n)    { return String(n).padStart(5); }
function ci(c)     { return c ? `[${pct(c.lower).trim()}, ${pct(c.upper).trim()}]` : '    —    '; }

// ── Collect per-symbol results ────────────────────────────────────────────────

const cfg    = TF_CONFIG[tf];
const to     = new Date().toISOString().slice(0, 10);
const from   = (() => {
  const d = new Date(); d.setFullYear(d.getFullYear() - cfg.histYears);
  return d.toISOString().slice(0, 10);
})();

console.log(`\nReversal Backtest — ${tf.toUpperCase()}  sample=${sample}  model=${REVERSAL_MODEL_VERSION}`);
console.log(`${cfg.candleLabel} · outcome ≥1% in ${cfg.fwdLabel} · symbols: ${symbols.length}`);
console.log('─────────────────────────────────────────────────────────────────────\n');

const btResults = [];
let skipped = 0, totalTideNa = 0;

for (const sym of symbols) {
  const daily = get(sym, from, to);
  if (daily.length < 50) { skipped++; continue; }

  if (sample === 'BOTH') {
    const isR  = backtestSeries(daily, tf, { sample: 'IS' });
    const oosR = backtestSeries(daily, tf, { sample: 'OOS' });
    if (isR.error || oosR.error) { skipped++; continue; }
    btResults.push(isR, oosR);
    if (sample !== 'IS') appendOosLog(sym, oosR);
    // Per-symbol brief
    const bd = isR.bull.dedup, brd = isR.bear.dedup;
    if (bd.signals > 0 || brd.signals > 0) {
      console.log(`  ${sym.padEnd(12)} bull:${fmt(bd.signals)} hit=${pct(bd.hitRate)} base=${pct(bd.baseRate)} edge=${edgeFmt(bd.edge)}  |  bear:${fmt(brd.signals)} hit=${pct(brd.hitRate)} base=${pct(brd.baseRate)} edge=${edgeFmt(brd.edge)}`);
    }
    continue;
  }

  const result = backtestSeries(daily, tf, { sample });
  if (result.error) { skipped++; continue; }

  btResults.push(result);
  totalTideNa += result.tideNaCount || 0;

  if (sample !== 'IS') appendOosLog(sym, result);

  const bd  = result.bull.dedup;
  const brd = result.bear.dedup;
  if (bd.signals > 0 || brd.signals > 0) {
    const lowB  = bd.lowSample  ? ' ⚠' : '';
    const lowBr = brd.lowSample ? ' ⚠' : '';
    console.log(`  ${sym.padEnd(12)} bull:${fmt(bd.signals)}${lowB} hit=${pct(bd.hitRate)} base=${pct(bd.baseRate)} edge=${edgeFmt(bd.edge)}  |  bear:${fmt(brd.signals)}${lowBr} hit=${pct(brd.hitRate)} base=${pct(brd.baseRate)} edge=${edgeFmt(brd.edge)}`);
  }
}

console.log(`\n  (Skipped ${skipped} symbols with insufficient data)`);
if (totalTideNa > 0) console.log(`  (Tide n/a on ${totalTideNa} leading bars across all symbols — excluded from evaluation)`);
console.log('');

// ── Pooled results (from runner — base rate is Σhits/Σbars, not from signal bars) ──

const pooled = poolBacktests(btResults);

function printStats(label, s, buckets) {
  console.log(`  ${label}`);
  console.log(`    Signals : ${s.signals}  (${s.withOutcome} with known outcome)`);
  if (s.hitRate !== null) {
    console.log(`    Hit rate: ${pct(s.hitRate)}  95% CI ${ci(s.hitCI)}`);
    console.log(`    Base rate: ${pct(s.baseRate)}  (all bars in IS window)`);
    console.log(`    Edge    : ${edgeFmt(s.edge)}  95% CI ${ci(s.edgeCI)}`);
    console.log(`    Avg directional move: ${s.avgDirectionalMove !== null ? (s.avgDirectionalMove >= 0 ? '+' : '') + s.avgDirectionalMove.toFixed(2) + '%' : '—'}`);
  }
  console.log(`    Verdict : ${s.verdict.toUpperCase()}`);
  console.log('');

  if (buckets.some(b => b.count > 0)) {
    console.log(`    Score-bucket breakdown:`);
    console.log(`      Bucket  Count  HitRate  95% CI               AvgMove`);
    console.log(`      ──────  ─────  ───────  ───────────────────  ───────`);
    for (const b of buckets) {
      if (b.count === 0) continue;
      const mv = b.avgDirectionalMove !== null
        ? (b.avgDirectionalMove >= 0 ? '+' : '') + b.avgDirectionalMove.toFixed(1).padStart(4) + '%'
        : '  —  ';
      console.log(`      ${b.bucket.padEnd(6)}  ${fmt(b.count)}    ${pct(b.hitRate)}  ${ci(b.hitCI).padEnd(21)}  ${mv}`);
    }
    console.log('');
  }
}

console.log('══════════════════════════════════════════════════════════════════════');
console.log('  POOLED RESULTS  (base rate = Σbull/bear hits / Σ all IS bars)');
console.log('══════════════════════════════════════════════════════════════════════\n');

printStats('BULL ↑', pooled.bull, pooled.bullBuckets);
printStats('BEAR ↓', pooled.bear, pooled.bearBuckets);

console.log(`  IS window: ${pooled.pooledBaseBars} total bars across all symbols`);
console.log(`  Bull base: ${pooled.pooledBaseBullHits} bars with 1%+ up move  (${pct(pooled.baseRateBull).trim()})`);
console.log(`  Bear base: ${pooled.pooledBaseBearHits} bars with 1%+ down move (${pct(pooled.baseRateBear).trim()})`);
console.log('');
