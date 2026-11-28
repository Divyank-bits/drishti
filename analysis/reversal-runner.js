/**
 * @file reversal-runner.js
 * @description Phase 10: shared reversal confluence runner used by both the live
 *              scan (report-server.js) and the backtest CLI (reversal-backtest.js).
 *
 *              Exports:
 *                TF_CONFIG        — timeframe meta
 *                buildTideGetter  — higher-TF trend getter with no lookahead
 *                scoreBar         — score one bar; null when both sides < threshold
 *                scoreBarFull     — score one bar; always returns both sides
 *                scanSeries       — walk a series and return all signal objects
 *                backtestSeries   — full backtest with base rate, dedup, buckets
 *                poolBacktests    — pool results across symbols with Wilson 95% CI
 */

'use strict';

const { toWeekly, toMonthly, toYearly } = require('../data/daily-candles');
const { buildFeatures }                 = require('./features');
const { reversalConfluence, REVERSAL_MODEL_VERSION } = require('./reversal-confluence');
const { trendAt }                       = require('./swings');
const config                            = require('../config');

const SIGNAL_THRESHOLD = 45;   // MODERATE >= 45
const OUTCOME_PCT      = 1.0;  // minimum % move to call it a confirmed reversal
const IS_OOS_GAP       = 5;    // bars to exclude before OOS boundary (IS outcomes never use OOS data)

// ── Timeframe configs ─────────────────────────────────────────────────────────
//   Weekly trade  → daily candles   (5 days forward)
//   Monthly trade → weekly candles  (4 weeks forward)
//   Yearly trade  → monthly candles (3 months forward)
const TF_CONFIG = {
  weekly:  { fn: d => d,    keyField: 'date',     label: 'Weekly trade',  candleLabel: 'Daily candles',   warmup: 50, fwdBars: 5,  fwdLabel: '5 days',   histYears: 5, levelLookback: 250 },
  monthly: { fn: toWeekly,  keyField: 'weekKey',  label: 'Monthly trade', candleLabel: 'Weekly candles',  warmup: 50, fwdBars: 4,  fwdLabel: '4 weeks',  histYears: 5, levelLookback: 78  },
  yearly:  { fn: toMonthly, keyField: 'monthKey', label: 'Yearly trade',  candleLabel: 'Monthly candles', warmup: 24, fwdBars: 3,  fwdLabel: '3 months', histYears: 7, levelLookback: 48  },
};

// ── Date key helpers ──────────────────────────────────────────────────────────

function dateToIsoWeek(dateStr) {
  const d   = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const ys  = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const wk  = Math.ceil(((d - ys) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

function weekKeyToMonthKey(wk) {
  const [yr, wn] = wk.split('-W').map(Number);
  const jan4     = new Date(Date.UTC(yr, 0, 4));
  const monday   = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - (jan4.getUTCDay() || 7) + 1 + (wn - 1) * 7);
  return monday.toISOString().slice(0, 7);  // 'YYYY-MM'
}

// ── Tide getter — no lookahead ────────────────────────────────────────────────
/**
 * Returns a function (candle) → 'UP'|'DOWN'|'SIDEWAYS'|null
 *
 * For bar in period P the tide is the trend of the LAST COMPLETED higher-TF
 * candle STRICTLY BEFORE P (k < hKey, never k <= hKey).
 *
 *   Weekly trade  (daily candles)   → tide from last completed week
 *   Monthly trade (weekly candles)  → tide from last completed month
 *   Yearly trade  (monthly candles) → tide from last completed year
 *
 * Returns null (not 'SIDEWAYS') when EMA50 is not available on that higher-TF
 * candle (too little history).  Scores 0 and shows "Tide n/a" on the dashboard.
 *
 * @param {Array}  rawDaily
 * @param {object} cfg — entry from TF_CONFIG
 * @returns {function}
 */
function buildTideGetter(rawDaily, cfg) {
  let hCandles;
  if (cfg.keyField === 'date')         hCandles = toWeekly(rawDaily).filter(c => !c.partial);
  else if (cfg.keyField === 'weekKey') hCandles = toMonthly(rawDaily).filter(c => !c.partial);
  else                                 hCandles = toYearly(rawDaily).filter(c => !c.partial);

  if (hCandles.length < 10) return () => null;

  const hFeatures = buildFeatures(hCandles);

  // Build ordered array of [key, trend] — Map preserves insertion order
  const trendEntries = [];
  for (let j = 0; j < hCandles.length; j++) {
    const hc  = hCandles[j];
    const key = hc.weekKey || hc.monthKey || hc.yearKey;
    const tr  = hFeatures.ema50[j] !== null ? trendAt(hFeatures, j) : null;
    trendEntries.push([key, tr]);
  }

  return function getTide(candle) {
    let hKey;
    if (cfg.keyField === 'date')         hKey = dateToIsoWeek(candle.date);
    else if (cfg.keyField === 'weekKey') hKey = weekKeyToMonthKey(candle.weekKey);
    else                                 hKey = (candle.monthKey || '').slice(0, 4);

    if (!hKey) return null;

    // Find the most recent completed higher-TF candle STRICTLY BEFORE hKey
    let result = null;
    for (const [k, v] of trendEntries) {
      if (k < hKey) result = v;
      else break;
    }
    return result;
  };
}

// ── Score one bar ─────────────────────────────────────────────────────────────
/**
 * @param {object} ctx — { candles, features, getTide, cfg }
 * @param {number} i   — bar index
 * @returns {{ label, close, dir, trend, score, grade, firedSigs, allFired, sl, target, rr, tideTrend }}
 *   or null when score < SIGNAL_THRESHOLD on both sides
 */
function scoreBar(ctx, i) {
  const { candles, features, getTide, cfg } = ctx;
  const tideTrend = getTide ? getTide(candles[i]) : null;
  const r         = reversalConfluence(candles, features, i, { tideTrend, levelLookback: cfg.levelLookback });
  const close     = candles[i].close;
  const keyField  = cfg.keyField;
  const label     = candles[i][keyField];

  const bullFired = r.bullish.score >= SIGNAL_THRESHOLD;
  const bearFired = r.bearish.score >= SIGNAL_THRESHOLD;
  if (!bullFired && !bearFired) return null;

  const dir       = r.bullish.score >= r.bearish.score ? 'BULL' : 'BEAR';
  const score     = dir === 'BULL' ? r.bullish.score : r.bearish.score;
  const grade     = dir === 'BULL' ? r.bullish.grade : r.bearish.grade;
  const side      = dir === 'BULL' ? r.bullish : r.bearish;
  const firedSigs = side.signals.filter(s => s.fired).map(s => s.id);
  const allFired  = [...r.bullish.signals, ...r.bearish.signals].filter(s => s.fired);

  return { label, close, dir, trend: r.trend, score, grade, firedSigs, allFired,
           sl: side.sl, target: side.target, rr: side.rr,
           tideTrend, bullScore: r.bullish.score, bearScore: r.bearish.score,
           bullSignals: r.bullish.signals, bearSignals: r.bearish.signals };
}

// ── Score one bar (full — always returns both sides) ─────────────────────────
/**
 * Like scoreBar but never returns null — returns both bull and bear sides
 * regardless of threshold. Used by live scan displays that need all bars.
 *
 * @returns {{ label, close, dir, trend, tideTrend, bull, bear, bullScore, bearScore }}
 */
function scoreBarFull(ctx, i) {
  const { candles, features, getTide, cfg } = ctx;
  const tideTrend = getTide ? getTide(candles[i]) : null;
  const r         = reversalConfluence(candles, features, i, { tideTrend, levelLookback: cfg.levelLookback });
  const close     = candles[i].close;
  const label     = candles[i][cfg.keyField];
  const dir       = r.bullish.score >= r.bearish.score ? 'BULL' : 'BEAR';

  return {
    label, close, dir, trend: r.trend, tideTrend,
    bull: r.bullish, bear: r.bearish,
    bullScore: r.bullish.score, bearScore: r.bearish.score,
  };
}

// ── Wilson 95% confidence interval for a proportion ──────────────────────────
function wilsonCI(k, n, z = 1.96) {
  if (n === 0) return { lower: 0, upper: 1 };
  const p     = k / n;
  const z2    = z * z;
  const denom = 1 + z2 / n;
  const ctr   = (p + z2 / (2 * n)) / denom;
  const mgn   = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / denom;
  return { lower: Math.max(0, ctr - mgn), upper: Math.min(1, ctr + mgn) };
}

// ── 95% CI for the difference of two proportions (Wald) ──────────────────────
function edgeDiffCI(pH, nH, pB, nB, z = 1.96) {
  if (!nH || !nB) return null;
  const se   = Math.sqrt(pH * (1 - pH) / nH + pB * (1 - pB) / nB);
  const diff = pH - pB;
  return { lower: diff - z * se, upper: diff + z * se };
}

// ── Scan a whole series ───────────────────────────────────────────────────────
/**
 * Walk the series from warmup onwards and return all signal objects with outcomes.
 *
 * @param {Array}  rawDaily
 * @param {string} tf — 'weekly'|'monthly'|'yearly'
 * @param {object} [opts]
 * @param {string} [opts.sample] — 'IS'|'OOS'|'BOTH' (default 'IS')
 * @returns {{ signals: Array, cfg, candles, oosStart: number }}
 */
function scanSeries(rawDaily, tf, opts = {}) {
  const cfg     = TF_CONFIG[tf] || TF_CONFIG.weekly;
  const candles = cfg.fn(rawDaily).filter(c => !c.partial);
  if (candles.length < cfg.warmup + 2) return { signals: [], cfg, candles, oosStart: candles.length };

  const features  = buildFeatures(candles);
  const getTide   = buildTideGetter(rawDaily, cfg);

  const oosCount  = Math.floor(candles.length * config.SWING_BT_OOS_FRACTION);
  const oosStart  = candles.length - oosCount;

  const sample    = opts.sample || 'IS';
  const startBar  = sample === 'OOS' ? oosStart : cfg.warmup;
  const endBar    = sample === 'IS'  ? oosStart : candles.length;

  const ctx = { candles, features, getTide, cfg };
  const signals = [];

  for (let i = startBar; i < endBar; i++) {
    const sig = scoreBar(ctx, i);
    if (!sig) continue;

    // Attach forward outcome
    const fwdIdx = i + cfg.fwdBars;
    if (fwdIdx < candles.length) {
      const fwdClose = candles[fwdIdx].close;
      const pctMove  = ((fwdClose - sig.close) / sig.close) * 100;
      sig.pctMove    = pctMove;
      sig.outcome    = `${pctMove >= 0 ? '+' : ''}${pctMove.toFixed(1)}%`;
      sig.correct    = sig.dir === 'BULL' ? pctMove >= OUTCOME_PCT : pctMove <= -OUTCOME_PCT;
    } else {
      sig.pctMove = null; sig.outcome = null; sig.correct = null;
    }

    signals.push(sig);
  }

  return { signals, cfg, candles, oosStart };
}

// ── Full backtest with base rate, dedup, buckets ──────────────────────────────
/**
 * @param {Array}  rawDaily
 * @param {string} tf
 * @param {object} [opts]
 * @param {string} [opts.sample] — 'IS'|'OOS'|'BOTH' (default 'IS')
 * @returns {object} backtest result object
 */
function backtestSeries(rawDaily, tf, opts = {}) {
  const cfg     = TF_CONFIG[tf] || TF_CONFIG.weekly;
  const candles = cfg.fn(rawDaily).filter(c => !c.partial);
  if (candles.length < cfg.warmup + 2) {
    return { error: 'not enough candles', candles: candles.length, needed: cfg.warmup + 2 };
  }

  const features  = buildFeatures(candles);
  const getTide   = buildTideGetter(rawDaily, cfg);

  const oosCount  = Math.floor(candles.length * config.SWING_BT_OOS_FRACTION);
  const oosStart  = candles.length - oosCount;

  const sample    = opts.sample || 'IS';
  const startBar  = sample === 'OOS' ? oosStart : cfg.warmup;
  const endBar    = sample === 'IS'  ? oosStart : candles.length;

  // ── Find first bar where Tide is available ────────────────────────────────
  let tideStartBar = startBar;
  while (tideStartBar < endBar && getTide(candles[tideStartBar]) === null) tideStartBar++;
  const tideNaCount = tideStartBar - startBar;

  // IS outcomes must not use OOS bars: last valid outcome fwdIdx < oosStart - IS_OOS_GAP
  const isOutcomeCutoff = sample === 'IS' ? oosStart - IS_OOS_GAP : Infinity;

  const ctx = { candles, features, getTide, cfg };

  // ── Compute base rate over the same bars signals are evaluated on ─────────
  let baseBullHits = 0, baseBearHits = 0, baseBars = 0;
  for (let i = tideStartBar; i < endBar; i++) {
    const fwdIdx = i + cfg.fwdBars;
    if (fwdIdx >= candles.length) continue;
    if (fwdIdx >= isOutcomeCutoff) continue;
    const pctMove = ((candles[fwdIdx].close - candles[i].close) / candles[i].close) * 100;
    if (pctMove >= OUTCOME_PCT)  baseBullHits++;
    if (pctMove <= -OUTCOME_PCT) baseBearHits++;
    baseBars++;
  }
  const baseRateBull = baseBars > 0 ? baseBullHits / baseBars : null;
  const baseRateBear = baseBars > 0 ? baseBearHits / baseBars : null;

  // ── Walk and collect raw signals ──────────────────────────────────────────
  const rawSignals = [];
  for (let i = tideStartBar; i < endBar; i++) {
    const sig = scoreBar(ctx, i);
    if (!sig) continue;

    const fwdIdx = i + cfg.fwdBars;
    if (fwdIdx < candles.length && fwdIdx < isOutcomeCutoff) {
      const pctMove  = ((candles[fwdIdx].close - sig.close) / sig.close) * 100;
      sig.pctMove    = pctMove;
      sig.correct    = sig.dir === 'BULL' ? pctMove >= OUTCOME_PCT : pctMove <= -OUTCOME_PCT;
    } else {
      sig.pctMove = null; sig.correct = null;
    }

    sig.barIndex = i;
    rawSignals.push(sig);
  }

  // ── De-duplicate: skip same-direction signals within fwdBars ─────────────
  const dedupSignals = [];
  let lastBullBar = -Infinity, lastBearBar = -Infinity;
  for (const sig of rawSignals) {
    if (sig.dir === 'BULL') {
      if (sig.barIndex - lastBullBar > cfg.fwdBars) {
        dedupSignals.push(sig);
        lastBullBar = sig.barIndex;
      }
    } else {
      if (sig.barIndex - lastBearBar > cfg.fwdBars) {
        dedupSignals.push(sig);
        lastBearBar = sig.barIndex;
      }
    }
  }

  function stats(arr, dir) {
    const withOutcome = arr.filter(s => s.pctMove !== null);
    const hits        = withOutcome.filter(s => s.correct);
    const hitRate     = withOutcome.length > 0 ? hits.length / withOutcome.length : null;
    const baseRate    = dir === 'BULL' ? baseRateBull : baseRateBear;
    const edge        = hitRate !== null && baseRate !== null ? hitRate - baseRate : null;
    const avgMove     = withOutcome.length > 0
      ? withOutcome.reduce((s, x) => s + (dir === 'BULL' ? x.pctMove : -x.pctMove), 0) / withOutcome.length
      : null;
    return {
      signals:    arr.length,
      withOutcome: withOutcome.length,
      hits:       hits.length,
      hitRate,
      baseRate,
      edge,
      avgDirectionalMove: avgMove,
      lowSample: arr.length < config.SWING_BT_MIN_TRADES,
    };
  }

  const bullDedup = dedupSignals.filter(s => s.dir === 'BULL');
  const bearDedup = dedupSignals.filter(s => s.dir === 'BEAR');

  // ── Score-bucket table ────────────────────────────────────────────────────
  const BUCKETS = [
    { label: '45–54', min: 45, max: 54 },
    { label: '55–64', min: 55, max: 64 },
    { label: '65–79', min: 65, max: 79 },
    { label: '80+',   min: 80, max: 999 },
  ];

  function bucketStats(sigs) {
    return BUCKETS.map(b => {
      const inBucket    = sigs.filter(s => s.score >= b.min && s.score <= b.max && s.pctMove !== null);
      const hits        = inBucket.filter(s => s.correct);
      const hitRate     = inBucket.length > 0 ? hits.length / inBucket.length : null;
      const avgMove     = inBucket.length > 0
        ? inBucket.reduce((sum, s) => sum + (s.dir === 'BULL' ? s.pctMove : -s.pctMove), 0) / inBucket.length
        : null;
      return { bucket: b.label, count: inBucket.length, hitRate, avgDirectionalMove: avgMove };
    });
  }

  return {
    tf, sample,
    modelVersion: REVERSAL_MODEL_VERSION,
    oosStart: candles[oosStart] ? candles[oosStart].date || candles[oosStart][cfg.keyField] : null,
    totalBars: endBar - tideStartBar,
    baseBars, baseBullHits, baseBearHits, tideNaCount,
    bull: {
      raw:   stats(rawSignals.filter(s => s.dir === 'BULL'), 'BULL'),
      dedup: stats(bullDedup, 'BULL'),
      buckets: bucketStats(bullDedup),
    },
    bear: {
      raw:   stats(rawSignals.filter(s => s.dir === 'BEAR'), 'BEAR'),
      dedup: stats(bearDedup, 'BEAR'),
      buckets: bucketStats(bearDedup),
    },
    rawCount:   rawSignals.length,
    dedupCount: dedupSignals.length,
    signals:    dedupSignals,
  };
}

// ── Pool backtest results across symbols with Wilson 95% CI ───────────────────
/**
 * @param {Array} resultsArr — array of backtestSeries() return values
 * @returns {{ bull, bear, bullBuckets, bearBuckets, pooledBaseBars, baseRateBull, baseRateBear }}
 */
function poolBacktests(resultsArr) {
  let pooledBaseBars = 0, pooledBaseBullHits = 0, pooledBaseBearHits = 0;
  const allBullSigs = [], allBearSigs = [];

  for (const r of resultsArr) {
    if (!r || r.error) continue;
    pooledBaseBars     += r.baseBars     || 0;
    pooledBaseBullHits += r.baseBullHits || 0;
    pooledBaseBearHits += r.baseBearHits || 0;
    for (const s of (r.signals || [])) {
      if (s.dir === 'BULL') allBullSigs.push(s);
      else                   allBearSigs.push(s);
    }
  }

  const baseRateBull = pooledBaseBars > 0 ? pooledBaseBullHits / pooledBaseBars : null;
  const baseRateBear = pooledBaseBars > 0 ? pooledBaseBearHits / pooledBaseBars : null;

  function pooledStats(sigs, baseRate) {
    const withOutcome = sigs.filter(s => s.pctMove !== null);
    const hits        = withOutcome.filter(s => s.correct);
    const nH          = withOutcome.length;
    const hitRate     = nH > 0 ? hits.length / nH : null;
    const hitCI       = nH > 0 ? wilsonCI(hits.length, nH) : null;
    const edge        = hitRate !== null && baseRate !== null ? hitRate - baseRate : null;
    const edgeCI      = hitRate !== null && baseRate !== null && nH > 0 && pooledBaseBars > 0
                        ? edgeDiffCI(hitRate, nH, baseRate, pooledBaseBars) : null;
    const avgMove     = nH > 0
      ? withOutcome.reduce((acc, x) => acc + (x.dir === 'BULL' ? x.pctMove : -x.pctMove), 0) / nH
      : null;
    const lowSample   = sigs.length < config.SWING_BT_MIN_TRADES;

    let verdict;
    if (sigs.length < config.SWING_BT_MIN_TRADES) verdict = 'not enough signals';
    else if (edgeCI !== null && edgeCI.lower > 0)  verdict = 'edge detected';
    else                                            verdict = 'no detectable edge';

    return { signals: sigs.length, withOutcome: nH, hits: hits.length,
             hitRate, hitCI, baseRate, edge, edgeCI, avgDirectionalMove: avgMove,
             lowSample, verdict };
  }

  const BUCKETS = [
    { label: '45–54', min: 45, max: 54 },
    { label: '55–64', min: 55, max: 64 },
    { label: '65–79', min: 65, max: 79 },
    { label: '80+',   min: 80, max: 999 },
  ];

  function pooledBuckets(sigs) {
    return BUCKETS.map(b => {
      const inB    = sigs.filter(s => s.score >= b.min && s.score <= b.max && s.pctMove !== null);
      const hits   = inB.filter(s => s.correct);
      const hitCI  = inB.length > 0 ? wilsonCI(hits.length, inB.length) : null;
      const hitRate = inB.length > 0 ? hits.length / inB.length : null;
      const avgMove = inB.length > 0
        ? inB.reduce((acc, s) => acc + (s.dir === 'BULL' ? s.pctMove : -s.pctMove), 0) / inB.length
        : null;
      return { bucket: b.label, count: inB.length, hitRate, hitCI, avgDirectionalMove: avgMove };
    });
  }

  return {
    bull: pooledStats(allBullSigs, baseRateBull),
    bear: pooledStats(allBearSigs, baseRateBear),
    bullBuckets: pooledBuckets(allBullSigs),
    bearBuckets: pooledBuckets(allBearSigs),
    pooledBaseBars, pooledBaseBullHits, pooledBaseBearHits,
    baseRateBull, baseRateBear,
  };
}

module.exports = { TF_CONFIG, buildTideGetter, scoreBar, scoreBarFull, scanSeries, backtestSeries, poolBacktests, SIGNAL_THRESHOLD, OUTCOME_PCT };
