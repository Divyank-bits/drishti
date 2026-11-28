/**
 * @file trade-stats.js
 * @description Phase 11: summary statistics, Wilson 95% win-rate CI, deterministic
 *              week-block bootstrap intervals for mean R and (SIGNAL - CONTROL) diff,
 *              and pre-registered verdict evaluation.
 */

'use strict';

const config = require('../config');

/**
 * Compute ISO-8601 week key ('YYYY-Www') from a 'YYYY-MM-DD' date string.
 *
 * @param {string} dateStr
 * @returns {string}
 */
function dateToIsoWeek(dateStr) {
  const d   = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const ys  = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const wk  = Math.ceil(((d - ys) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

/**
 * Mulberry32 seeded PRNG returning floats in [0, 1).
 * @param {number} seed
 * @returns {function(): number}
 */
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Wilson 95% confidence interval for a binomial proportion.
 * @param {number} k — successes
 * @param {number} n — trials
 * @param {number} [z]
 * @returns {{ lower: number, upper: number } | null}
 */
function wilsonCI(k, n, z = 1.96) {
  if (n === 0) return null;
  const p     = k / n;
  const z2    = z * z;
  const denom = 1 + z2 / n;
  const ctr   = (p + z2 / (2 * n)) / denom;
  const mgn   = z * Math.sqrt((p * (1 - p)) / n + (z2 / (4 * n * n))) / denom;
  return { lower: Math.max(0, ctr - mgn), upper: Math.min(1, ctr + mgn) };
}

/**
 * Compute percentile from a sorted numeric array using linear interpolation.
 * @param {number[]} sorted
 * @param {number}   p — in [0, 1]
 * @returns {number}
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = p * (sorted.length - 1);
  const lo  = Math.floor(idx);
  const hi  = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Summarize a list of trade records.
 *
 * @param {Array} trades
 * @returns {object}
 */
function summarizeTrades(trades) {
  const n = trades.length;
  const exitMix = { TARGET: 0, STOP: 0, TIME_STOP: 0, END_OF_DATA: 0 };

  if (n === 0) {
    return {
      trades: 0,
      wins: 0,
      winRate: null,
      winRateCI: null,
      meanR: null,
      medianR: null,
      avgWinR: null,
      avgLossR: null,
      profitFactor: null,
      avgHoldDays: null,
      exitMix,
    };
  }

  let wins = 0;
  let sumR = 0;
  let sumWinR = 0;
  let sumLossR = 0;
  let lossCount = 0;
  let sumHold = 0;
  const rValues = [];

  for (const t of trades) {
    const r = t.resultR;
    rValues.push(r);
    sumR += r;
    sumHold += t.holdDays || 0;
    if (r > 0) {
      wins++;
      sumWinR += r;
    } else {
      lossCount++;
      sumLossR += r;
    }
    if (Object.prototype.hasOwnProperty.call(exitMix, t.exitReason)) {
      exitMix[t.exitReason]++;
    }
  }

  rValues.sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const medianR = n % 2 === 1 ? rValues[mid] : (rValues[mid - 1] + rValues[mid]) / 2;

  const winRate      = wins / n;
  const winRateCI    = wilsonCI(wins, n);
  const meanR        = sumR / n;
  const avgWinR      = wins > 0 ? sumWinR / wins : null;
  const avgLossR     = lossCount > 0 ? sumLossR / lossCount : null;
  const grossLoss    = Math.abs(sumLossR);
  const profitFactor = grossLoss > 0 ? sumWinR / grossLoss : (sumWinR > 0 ? Infinity : null);
  const avgHoldDays  = sumHold / n;

  return {
    trades: n,
    wins,
    winRate,
    winRateCI,
    meanR,
    medianR,
    avgWinR,
    avgLossR,
    profitFactor,
    avgHoldDays,
    exitMix,
  };
}

/**
 * Group trades by ISO week of signalDate into `{ weeks, byWeek }`.
 */
function groupByWeek(trades) {
  const byWeek = new Map();
  for (const t of trades) {
    const wk = dateToIsoWeek(t.signalDate);
    if (!byWeek.has(wk)) byWeek.set(wk, []);
    byWeek.get(wk).push(t.resultR);
  }
  const weeks = Array.from(byWeek.keys()).sort();
  return { weeks, byWeek };
}

/**
 * Deterministic week-block bootstrap 95% interval for mean R.
 *
 * @param {Array}  trades
 * @param {object} [opts]
 * @param {number} [opts.nBoot] — default 2000
 * @param {number} [opts.seed]  — default config.SWING_BT_BOOTSTRAP_SEED
 * @returns {{ mean: number, lower: number, upper: number, weeks: number } | null}
 */
function weekBlockBootstrapMeanR(trades, opts = {}) {
  if (!trades || trades.length === 0) return null;

  const nBoot = opts.nBoot || 2000;
  const seed  = opts.seed !== undefined ? opts.seed : config.SWING_BT_BOOTSTRAP_SEED;
  const rng   = makeRng(seed);

  const { weeks, byWeek } = groupByWeek(trades);
  const m = weeks.length;
  if (m === 0) return null;

  const mean = trades.reduce((s, t) => s + t.resultR, 0) / trades.length;
  const bootMeans = new Array(nBoot);

  for (let b = 0; b < nBoot; b++) {
    let sum = 0;
    let cnt = 0;
    for (let k = 0; k < m; k++) {
      const wk   = weeks[Math.floor(rng() * m)];
      const vals = byWeek.get(wk);
      for (let v = 0; v < vals.length; v++) {
        sum += vals[v];
        cnt++;
      }
    }
    bootMeans[b] = sum / cnt;
  }

  bootMeans.sort((a, b) => a - b);
  return {
    mean,
    lower: percentile(bootMeans, 0.025),
    upper: percentile(bootMeans, 0.975),
    weeks: m,
  };
}

/**
 * Deterministic week-block bootstrap 95% interval for the difference in mean R
 * (signalTrades minus controlTrades), resampling calendar weeks once and
 * computing both groups from the same resample.
 *
 * @param {Array}  signalTrades
 * @param {Array}  controlTrades
 * @param {object} [opts]
 * @returns {{ diff: number, lower: number, upper: number, weeks: number } | null}
 */
function weekBlockBootstrapDiff(signalTrades, controlTrades, opts = {}) {
  if (!signalTrades || !signalTrades.length || !controlTrades || !controlTrades.length) {
    return null;
  }

  const nBoot = opts.nBoot || 2000;
  const seed  = opts.seed !== undefined ? opts.seed : config.SWING_BT_BOOTSTRAP_SEED;
  const rng   = makeRng(seed);

  const sigByWeek  = new Map();
  const ctrlByWeek = new Map();
  const weekSet    = new Set();

  for (const t of signalTrades) {
    const wk = dateToIsoWeek(t.signalDate);
    weekSet.add(wk);
    if (!sigByWeek.has(wk)) sigByWeek.set(wk, []);
    sigByWeek.get(wk).push(t.resultR);
  }
  for (const t of controlTrades) {
    const wk = dateToIsoWeek(t.signalDate);
    weekSet.add(wk);
    if (!ctrlByWeek.has(wk)) ctrlByWeek.set(wk, []);
    ctrlByWeek.get(wk).push(t.resultR);
  }

  const weeks = Array.from(weekSet).sort();
  const m     = weeks.length;
  if (m === 0) return null;

  const sigMean  = signalTrades.reduce((s, t) => s + t.resultR, 0) / signalTrades.length;
  const ctrlMean = controlTrades.reduce((s, t) => s + t.resultR, 0) / controlTrades.length;
  const diff     = sigMean - ctrlMean;

  const bootDiffs = [];
  for (let b = 0; b < nBoot; b++) {
    let sigSum = 0, sigCnt = 0;
    let ctrlSum = 0, ctrlCnt = 0;

    for (let k = 0; k < m; k++) {
      const wk = weeks[Math.floor(rng() * m)];
      const sv = sigByWeek.get(wk);
      if (sv) {
        for (let i = 0; i < sv.length; i++) { sigSum += sv[i]; sigCnt++; }
      }
      const cv = ctrlByWeek.get(wk);
      if (cv) {
        for (let i = 0; i < cv.length; i++) { ctrlSum += cv[i]; ctrlCnt++; }
      }
    }

    if (sigCnt > 0 && ctrlCnt > 0) {
      bootDiffs.push((sigSum / sigCnt) - (ctrlSum / ctrlCnt));
    }
  }

  if (bootDiffs.length === 0) return null;
  bootDiffs.sort((a, b) => a - b);

  return {
    diff,
    lower: percentile(bootDiffs, 0.025),
    upper: percentile(bootDiffs, 0.975),
    weeks: m,
  };
}

/**
 * Pre-registered verdict rule:
 *   1. Fewer than SWING_BT_MIN_TRADES in LONG signal group → 'NOT ENOUGH TRADES'
 *   2. LONG signal mean R lower 95% CI > 0 AND (SIGNAL - CONTROL) diff lower 95% CI > 0 → 'EDGE FOUND'
 *   3. Otherwise → 'NO EVIDENCE OF EDGE'
 *
 * @param {object} params
 * @param {Array}  params.longSignalTrades
 * @param {object|null} params.longSignalBoot — from weekBlockBootstrapMeanR
 * @param {object|null} params.longDiffBoot   — from weekBlockBootstrapDiff
 * @returns {'EDGE FOUND'|'NO EVIDENCE OF EDGE'|'NOT ENOUGH TRADES'}
 */
function computeVerdict({ longSignalTrades, longSignalBoot, longDiffBoot }) {
  if (!longSignalTrades || longSignalTrades.length < config.SWING_BT_MIN_TRADES) {
    return 'NOT ENOUGH TRADES';
  }
  if (
    longSignalBoot && longSignalBoot.lower > 0 &&
    longDiffBoot   && longDiffBoot.lower > 0
  ) {
    return 'EDGE FOUND';
  }
  return 'NO EVIDENCE OF EDGE';
}

module.exports = {
  dateToIsoWeek,
  wilsonCI,
  summarizeTrades,
  weekBlockBootstrapMeanR,
  weekBlockBootstrapDiff,
  computeVerdict,
};
