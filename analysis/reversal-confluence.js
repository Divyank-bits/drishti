/**
 * @file reversal-confluence.js
 * @description Scores the probability of a trend reversal at bar i by counting
 *              how many independent signals align at that bar.
 *
 *              Returns a 0–100 score for BOTH bullish and bearish reversals,
 *              plus a full breakdown of which signals fired and how many points
 *              each contributed.
 *
 *              A score >= 65 is HIGH confluence.
 *              A score >= 45 is MODERATE.
 *              Below 45 is LOW — not a high-probability reversal zone.
 *
 * Signals checked (bullish / bearish are mirrors of each other):
 *
 *   Signal weights sized so a perfect 7-signal setup scores ~95-100 naturally.
 *   Cap at 100 is a safety net, not the norm.
 *
 *   Tier 1 — Trend context (SMM Steps 1 & 2 — highest weight):
 *     Tide +20/−25,  Wave +15/−12
 *   Tier 2 — Momentum divergence (supporting evidence):
 *     RSI divergence 18 pts,  Stoch divergence 12 pts
 *   Tier 3 — Price location (anchor):
 *     Pivot S/R 10–18 pts (touch-based, major=3+ only),  Dynamic S/R 6 pts
 *   Tier 4 — Entry trigger:
 *     Candlestick 4–15 pts,  EMA5 PCO/NCO 10 pts,  Fibonacci 10 pts
 *   Tier 5 — Confirmation:
 *     Volume 5–10 pts,  BB extreme 6 pts,  Body 4–8 pts,  RSI extreme 4 pts
 *   Penalty: ADX strong (>30) −6 pts,  ADX weak (<20) +6 pts
 *
 *   Minimum: 2 positive signals must fire.
 */

/** Model version — bump by hand on any change to signal logic or weights. */
const REVERSAL_MODEL_VERSION = '10.1';

'use strict';

const config    = require('../config');
const { levelsAt, dynamicLevelsAt } = require('./swings');
const { detectDivergence }          = require('./divergence');
const { retracementAt }             = require('./fibonacci');
const { detectAll }                 = require('./candles');
const { trendAt }                   = require('./swings');

// ── Candlestick pattern scoring ───────────────────────────────────────────────

const BULL_PATTERN_PTS = {
  'morning-star':        15,
  'three-white-soldiers':15,
  'bullish-engulfing':   12,
  'bullish-piercing':     8,
  'hammer':               8,
  'plain-bullish':        4,
};

const BEAR_PATTERN_PTS = {
  'evening-star':        15,
  'three-black-crows':   15,
  'bearish-engulfing':   12,
  'bearish-piercing':     8,
  'shooting-star':        8,
  'hanging-man':          8,
  'plain-bearish':        4,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function _nearLevel(price, levels, tolPct) {
  for (const lv of levels) {
    if (Math.abs(lv.price - price) / price <= tolPct) return lv;
  }
  return null;
}

// Points scale based on number of touches at a pivot level
// A level tested many times is far more significant than one tested twice
function _touchPoints(touches) {
  if (touches >= 6) return 18;
  if (touches >= 5) return 17;
  if (touches >= 4) return 15;
  if (touches >= 3) return 13;
  return 10;  // 2 touches (minor level)
}

// ── Main scorer ───────────────────────────────────────────────────────────────

/**
 * @param {Array}  candles  — daily candle array
 * @param {object} features — from buildFeatures()
 * @param {number} i        — bar index to evaluate
 * @param {object} [opts]   — optional overrides
 * @param {string|null} [opts.tideTrend] — 'UP'|'DOWN'|'SIDEWAYS' from the higher timeframe
 * @returns {{
 *   bullish: { score: number, grade: string, signals: Array },
 *   bearish: { score: number, grade: string, signals: Array },
 *   trend: string
 * }}
 *
 * Each signal: { id, label, points, fired, detail }
 */
function reversalConfluence(candles, features, i, opts = {}) {
  if (i < 1 || !features || !features.pivots) {
    return _empty();
  }

  const tideTrend    = opts.tideTrend    || null;   // 'UP'|'DOWN'|'SIDEWAYS'|null
  const levelLookback = opts.levelLookback || undefined;  // bars; undefined = use config default
  const close  = candles[i].close;
  const tolPct = config.SWING_AT_LEVEL_PCT / 100;

  // ── 1. Pivot S/R levels ───────────────────────────────────────────────────
  const { supports: pivotS, resistances: pivotR } = levelsAt(candles, features.pivots, i, levelLookback);
  // Only major levels (3+ touches or structural extreme) qualify for pivot-support/resistance scoring
  const nearMajorSupport    = _nearLevel(close, pivotS.filter(l => l.major), tolPct);
  const nearMajorResistance = _nearLevel(close, pivotR.filter(l => l.major), tolPct);

  // ── 2. Dynamic S/R (BB bands + EMA50) ────────────────────────────────────
  const { supports: dynS, resistances: dynR } = dynamicLevelsAt(candles, features, i);
  // Direction-correct: a dynamic resistance only counts if its price is >= close (i.e. the band
  // is truly overhead); a dynamic support only counts if its price is <= close (truly underfoot).
  // dynamicLevelsAt always lists bb-upper as resistance and bb-lower as support regardless of
  // where close is, so we filter here in the scorer to avoid double-counting when price has
  // already burst through a band.
  const nearDynSupport    = _nearLevel(close, dynS.filter(l => l.price <= close), tolPct);
  const nearDynResistance = _nearLevel(close, dynR.filter(l => l.price >= close), tolPct);

  // ── 3. RSI divergence ─────────────────────────────────────────────────────
  const maxDivAge = config.SWING_DIV_MAX_AGE_BARS;
  const rawRsiDiv = features.rsi14
    ? detectDivergence(features.pivots, features.rsi14, i, 'RSI')
    : { bullish: false, bearish: false, bullP2Index: null, bullP2Price: null, bearP2Index: null, bearP2Price: null };

  // Age check: divergence counts only when i - p2Index <= maxDivAge
  // Cancellation: bullish cancelled if any low in (p2Index, i] is below p2Price
  //               bearish cancelled if any high in (p2Index, i] is above p2Price
  function _divActive(rawDiv, side) {
    if (!rawDiv[side]) return false;
    const p2Idx   = side === 'bullish' ? rawDiv.bullP2Index : rawDiv.bearP2Index;
    const p2Price = side === 'bullish' ? rawDiv.bullP2Price : rawDiv.bearP2Price;
    if (p2Idx === null) return false;
    if (i - p2Idx > maxDivAge) return false;
    // Check for cancellation
    for (let k = p2Idx + 1; k <= i; k++) {
      if (side === 'bullish' && candles[k].low  < p2Price) return false;
      if (side === 'bearish' && candles[k].high > p2Price) return false;
    }
    return true;
  }

  const rsiDiv = {
    bullish: _divActive(rawRsiDiv, 'bullish'),
    bearish: _divActive(rawRsiDiv, 'bearish'),
  };

  // ── 4. Stochastic divergence ──────────────────────────────────────────────
  const rawStochDiv = features.stochK
    ? detectDivergence(features.pivots, features.stochK, i, 'STOCH')
    : { bullish: false, bearish: false, bullP2Index: null, bullP2Price: null, bearP2Index: null, bearP2Price: null };
  const stochDiv = {
    bullish: _divActive(rawStochDiv, 'bullish'),
    bearish: _divActive(rawStochDiv, 'bearish'),
  };

  // ── 5. Fibonacci retracement ──────────────────────────────────────────────
  // Direction-correct: bull side fires only after an up-leg (legDirection==='UP')
  // bear side fires only after a down-leg (legDirection==='DOWN')
  const fib = retracementAt(candles, features.pivots, i);
  const fibDeep     = fib && fib.classification === 'WATCHFUL';  // >= 61.8%
  const fibBullDeep = fibDeep && fib.legDirection === 'UP';
  const fibBearDeep = fibDeep && fib.legDirection === 'DOWN';

  // ── 6. Candlestick patterns ───────────────────────────────────────────────
  const trendFiveBarsAgo = i >= 5 ? trendAt(features, i - 5) : null;
  const patterns = detectAll(candles, i, trendFiveBarsAgo);

  let bullCandlePts = 0, bullCandleName = 'none';
  for (const [name, pts] of Object.entries(BULL_PATTERN_PTS)) {
    if (patterns.bullish.includes(name) && pts > bullCandlePts) {
      bullCandlePts = pts; bullCandleName = name;
    }
  }
  let bearCandlePts = 0, bearCandleName = 'none';
  for (const [name, pts] of Object.entries(BEAR_PATTERN_PTS)) {
    if (patterns.bearish.includes(name) && pts > bearCandlePts) {
      bearCandlePts = pts; bearCandleName = name;
    }
  }

  // ── 7. RSI extreme ────────────────────────────────────────────────────────
  const rsi = features.rsi14 ? features.rsi14[i] : null;
  const rsiOversold   = rsi !== null && rsi < 30;
  const rsiOverbought = rsi !== null && rsi > 70;

  // ── 8. Volume spike on this candle ───────────────────────────────────────
  // volRatio = current volume / 20-bar average; >=1.5 = meaningful surge
  // Direction-correct: bull side only fires on bullish candles; bear only on bearish
  const volRatio    = features.volRatio ? features.volRatio[i] : null;
  const isBullCandle = candles[i].close > candles[i].open;
  const isBearCandle = candles[i].close < candles[i].open;
  function _volPts(ratio) {
    if (ratio === null || ratio < 1.5) return 0;
    if (ratio >= 2.5) return 10;
    if (ratio >= 2.0) return 8;
    return 5;
  }
  const bullVolPts = isBullCandle ? _volPts(volRatio) : 0;
  const bearVolPts = isBearCandle ? _volPts(volRatio) : 0;

  // ── 9. Strong candle body (reversal conviction) ───────────────────────────
  // Body size relative to the 14-bar ATR — large body = decisive move
  // Direction-correct: bull body only fires when close > open; bear only when close < open
  const atr     = features.atr14 ? features.atr14[i] : null;
  const candle  = candles[i];
  const bodyPct = atr && atr > 0
    ? Math.abs(candle.close - candle.open) / atr
    : null;
  // >=1.0× ATR = decisive candle body; >=0.6× = moderate
  const strongBody    = bodyPct !== null && bodyPct >= 1.0;
  const moderateBody  = bodyPct !== null && bodyPct >= 0.6 && bodyPct < 1.0;
  const rawBodyPts    = strongBody ? 8 : moderateBody ? 4 : 0;
  const bullBodyPts   = isBullCandle ? rawBodyPts : 0;
  const bearBodyPts   = isBearCandle ? rawBodyPts : 0;

  // ── 10. BB position — price near extreme band, not just inside ────────────
  // Measures where price sits within the BB channel (0=lower band, 1=upper band)
  // Near extremes (<=0.15 or >=0.85) is more meaningful than mid-channel
  const bbUpper = features.bb2Upper  ? features.bb2Upper[i]  : null;
  const bbLower = features.bb2Lower  ? features.bb2Lower[i]  : null;
  const bbWidth = bbUpper && bbLower ? bbUpper - bbLower : null;
  const bbPos   = bbWidth && bbWidth > 0 ? (candle.close - bbLower) / bbWidth : null;
  // bbPos near 0 = at lower extreme (bullish), near 1 = at upper extreme (bearish)
  const atBBLowerExtreme = bbPos !== null && bbPos <= 0.15;
  const atBBUpperExtreme = bbPos !== null && bbPos >= 0.85;
  const bbExtremePts     = 6;   // flat bonus for being at a true BB extreme

  // ── 11. ADX — weak trend favours reversal; strong trend resists it ────────
  const adx = features.adx ? features.adx[i] : null;
  const adxWeak   = adx !== null && adx < 20;
  const adxStrong = adx !== null && adx > 30;
  const adxPts    = adxWeak ? 6 : adxStrong ? -6 : 0;  // negative = penalty

  // ── 12. EMA5 PCO / NCO — SMM Step 3 (corrected) ─────────────────────────
  // PCO = EMA5 crossed ABOVE EMA13 or EMA26 in last 3 bars → bullish
  // NCO = EMA5 crossed BELOW EMA13 or EMA26 in last 3 bars → bearish
  // SMM: "5 EMA PCO with 13 or 26 EMA in last 3 Periods"
  const ema5  = features.ema5;
  const ema13 = features.ema13;
  const ema26 = features.ema26;
  let pcoBull = false, ncoBear = false;
  let pcoDetail = null, ncoDetail = null;
  for (let k = Math.max(1, i - 2); k <= i; k++) {
    const e5c = ema5[k],  e5p = ema5[k - 1];
    const e13c = ema13[k], e13p = ema13[k - 1];
    const e26c = ema26[k], e26p = ema26[k - 1];
    if (e5c !== null && e5p !== null) {
      // PCO: EMA5 crossed above EMA13 or EMA26
      if ((e13p !== null && e5p <= e13p && e5c > e13c) ||
          (e26p !== null && e5p <= e26p && e5c > e26c)) {
        pcoBull   = true;
        pcoDetail = e5p <= e13p ? `EMA5 crossed above EMA13 (${e13c.toFixed(1)})` : `EMA5 crossed above EMA26 (${e26c.toFixed(1)})`;
      }
      // NCO: EMA5 crossed below EMA13 or EMA26
      if ((e13p !== null && e5p >= e13p && e5c < e13c) ||
          (e26p !== null && e5p >= e26p && e5c < e26c)) {
        ncoBear   = true;
        ncoDetail = e5p >= e13p ? `EMA5 crossed below EMA13 (${e13c.toFixed(1)})` : `EMA5 crossed below EMA26 (${e26c.toFixed(1)})`;
      }
    }
  }

  // ── 13. Wave — current TF oscillator direction (SMM Step 2) ──────────────
  // Wave Buy  = RSI > 50 AND rising over last 3 bars (oscillator in buy zone)
  // Wave Sell = RSI < 50 AND falling over last 3 bars (oscillator in sell zone)
  // +12 if wave agrees with signal; -10 if wave opposes
  const rsi3AgoPrev = rsi !== null && features.rsi14[Math.max(0, i - 3)] !== null
    ? features.rsi14[Math.max(0, i - 3)] : null;
  const waveBuyZone  = rsi !== null && rsi > 50 && rsi3AgoPrev !== null && rsi > rsi3AgoPrev;
  const waveSellZone = rsi !== null && rsi < 50 && rsi3AgoPrev !== null && rsi < rsi3AgoPrev;
  const waveBullPts  = waveBuyZone  ? 15 : waveSellZone ? -12 : 0;
  const waveBearPts  = waveSellZone ? 15 : waveBuyZone  ? -12 : 0;
  const waveDetail   = rsi !== null ? `rsi=${rsi.toFixed(1)} 3-bars-ago=${rsi3AgoPrev ? rsi3AgoPrev.toFixed(1) : '?'}` : null;

  // ── 13. Tide — higher TF trend agreement (SMM Step 1) ────────────────────
  // +15 if higher TF trend agrees with signal direction (true setup)
  // -15 if higher TF trend opposes signal direction (fighting the tide)
  //   0 if tide is SIDEWAYS or not provided
  const tideBullPts = tideTrend === 'UP' ? 20 : tideTrend === 'DOWN' ? -25 : 0;
  const tideBearPts = tideTrend === 'DOWN' ? 20 : tideTrend === 'UP' ? -25 : 0;

  // ── 14. Trend context (display only — not scored) ─────────────────────────
  const priorTrend = trendAt(features, i);

  // ── Build signal lists ────────────────────────────────────────────────────

  const bullSignals = [
    {
      id: 'pivot-support',
      label: nearMajorSupport ? `At pivot support (${nearMajorSupport.touches} touches)` : 'At pivot support',
      points: nearMajorSupport ? _touchPoints(nearMajorSupport.touches) : 0,
      fired: !!nearMajorSupport,
      detail: nearMajorSupport ? `level=${nearMajorSupport.price.toFixed(1)} touches=${nearMajorSupport.touches} major=${nearMajorSupport.major}` : null,
    },
    {
      id: 'dynamic-support', label: 'At dynamic support (BB/EMA50)', points: 6,
      fired: !!nearDynSupport,
      detail: nearDynSupport ? `source=${nearDynSupport.source} level=${nearDynSupport.price.toFixed(1)}` : null,
    },
    {
      id: 'rsi-divergence', label: 'RSI bullish divergence', points: 18,
      fired: rsiDiv.bullish,
      detail: rsiDiv.bullish ? `rsi=${rsi !== null ? rsi.toFixed(1) : 'n/a'}` : null,
    },
    {
      id: 'stoch-divergence', label: 'Stoch bullish divergence', points: 12,
      fired: stochDiv.bullish,
      detail: stochDiv.bullish ? 'price lower low, stoch higher low' : null,
    },
    {
      id: 'fibonacci', label: 'Deep Fibonacci pullback (>=61.8%, after up-leg)', points: 10,
      fired: fibBullDeep,
      detail: fib ? `retracement=${fib.pct.toFixed(1)}% leg=${fib.legDirection}` : null,
    },
    {
      id: 'candlestick', label: 'Bullish reversal candle', points: bullCandlePts,
      fired: bullCandlePts > 0,
      detail: bullCandleName !== 'none' ? bullCandleName : null,
    },
    {
      id: 'rsi-extreme', label: 'RSI oversold (<30)', points: 4,
      fired: rsiOversold,
      detail: rsi !== null ? `rsi=${rsi.toFixed(1)}` : null,
    },
    {
      id: 'volume-spike', label: 'Volume surge on bullish candle', points: bullVolPts,
      fired: bullVolPts > 0,
      detail: volRatio !== null ? `vol=${volRatio.toFixed(2)}x avg` : null,
    },
    {
      id: 'body-size', label: 'Strong bullish candle body', points: bullBodyPts,
      fired: bullBodyPts > 0,
      detail: bodyPct !== null ? `body=${bodyPct.toFixed(2)}x ATR` : null,
    },
    {
      id: 'bb-extreme', label: 'Price at BB lower extreme', points: bbExtremePts,
      fired: atBBLowerExtreme,
      detail: bbPos !== null ? `bb-position=${(bbPos * 100).toFixed(0)}% (0=lower band)` : null,
    },
    {
      id: 'adx-context',
      label: adxWeak ? 'Weak trend (ADX<20) — reversal easier' : adxStrong ? 'Strong trend (ADX>30) — reversal harder' : 'Moderate trend (ADX 20–30)',
      points: adxPts,  // signed: positive = bonus, negative = penalty
      fired: adxPts !== 0,
      detail: adx !== null ? `adx=${adx.toFixed(1)}` : null,
    },
    {
      id: 'ema5-pco', label: 'EMA5 PCO — EMA5 crossed above EMA13/26 (last 3 bars)',
      points: 10,
      fired: pcoBull,
      detail: pcoDetail,
    },
    {
      id: 'wave', label: waveBuyZone ? 'Wave agrees (RSI>50, rising)' : waveSellZone ? 'Wave opposes (RSI<50, falling)' : 'Wave neutral',
      points: waveBullPts,
      fired: waveBullPts !== 0,
      detail: waveDetail,
    },
    {
      id: 'tide', label: tideTrend === 'UP' ? 'Tide agrees (higher TF: UP)' : tideTrend === 'DOWN' ? 'Tide opposes (higher TF: DOWN)' : 'Tide neutral (higher TF sideways)',
      points: tideBullPts,  // signed
      fired: tideTrend !== null && tideBullPts !== 0,
      detail: tideTrend ? `higher-TF=${tideTrend}` : null,
    },
  ];

  const bearSignals = [
    {
      id: 'pivot-resistance',
      label: nearMajorResistance ? `At pivot resistance (${nearMajorResistance.touches} touches)` : 'At pivot resistance',
      points: nearMajorResistance ? _touchPoints(nearMajorResistance.touches) : 0,
      fired: !!nearMajorResistance,
      detail: nearMajorResistance ? `level=${nearMajorResistance.price.toFixed(1)} touches=${nearMajorResistance.touches} major=${nearMajorResistance.major}` : null,
    },
    {
      id: 'dynamic-resistance', label: 'At dynamic resistance (BB/EMA50)', points: 6,
      fired: !!nearDynResistance,
      detail: nearDynResistance ? `source=${nearDynResistance.source} level=${nearDynResistance.price.toFixed(1)}` : null,
    },
    {
      id: 'rsi-divergence', label: 'RSI bearish divergence', points: 18,
      fired: rsiDiv.bearish,
      detail: rsiDiv.bearish ? `rsi=${rsi !== null ? rsi.toFixed(1) : 'n/a'}` : null,
    },
    {
      id: 'stoch-divergence', label: 'Stoch bearish divergence', points: 12,
      fired: stochDiv.bearish,
      detail: stochDiv.bearish ? 'price higher high, stoch lower high' : null,
    },
    {
      id: 'fibonacci', label: 'Deep Fibonacci bounce (>=61.8%, after down-leg)', points: 10,
      fired: fibBearDeep,
      detail: fib ? `retracement=${fib.pct.toFixed(1)}% leg=${fib.legDirection}` : null,
    },
    {
      id: 'candlestick', label: 'Bearish reversal candle', points: bearCandlePts,
      fired: bearCandlePts > 0,
      detail: bearCandleName !== 'none' ? bearCandleName : null,
    },
    {
      id: 'rsi-extreme', label: 'RSI overbought (>70)', points: 4,
      fired: rsiOverbought,
      detail: rsi !== null ? `rsi=${rsi.toFixed(1)}` : null,
    },
    {
      id: 'volume-spike', label: 'Volume surge on bearish candle', points: bearVolPts,
      fired: bearVolPts > 0,
      detail: volRatio !== null ? `vol=${volRatio.toFixed(2)}x avg` : null,
    },
    {
      id: 'body-size', label: 'Strong bearish candle body', points: bearBodyPts,
      fired: bearBodyPts > 0,
      detail: bodyPct !== null ? `body=${bodyPct.toFixed(2)}x ATR` : null,
    },
    {
      id: 'bb-extreme', label: 'Price at BB upper extreme', points: bbExtremePts,
      fired: atBBUpperExtreme,
      detail: bbPos !== null ? `bb-position=${(bbPos * 100).toFixed(0)}% (100=upper band)` : null,
    },
    {
      id: 'adx-context',
      label: adxWeak ? 'Weak trend (ADX<20) — reversal easier' : adxStrong ? 'Strong trend (ADX>30) — reversal harder' : 'Moderate trend (ADX 20–30)',
      points: adxPts,
      fired: adxPts !== 0,
      detail: adx !== null ? `adx=${adx.toFixed(1)}` : null,
    },
    {
      id: 'ema5-nco', label: 'EMA5 NCO — EMA5 crossed below EMA13/26 (last 3 bars)',
      points: 10,
      fired: ncoBear,
      detail: ncoDetail,
    },
    {
      id: 'wave', label: waveSellZone ? 'Wave agrees (RSI<50, falling)' : waveBuyZone ? 'Wave opposes (RSI>50, rising)' : 'Wave neutral',
      points: waveBearPts,
      fired: waveBearPts !== 0,
      detail: waveDetail,
    },
    {
      id: 'tide', label: tideTrend === 'DOWN' ? 'Tide agrees (higher TF: DOWN)' : tideTrend === 'UP' ? 'Tide opposes (higher TF: UP)' : 'Tide neutral (higher TF sideways)',
      points: tideBearPts,  // signed
      fired: tideTrend !== null && tideBearPts !== 0,
      detail: tideTrend ? `higher-TF=${tideTrend}` : null,
    },
  ];

  // ── R:R — Risk to Reward calculation (SMM Step 13: must be ≥ 3) ──────────
  // Entry = current close (approximate market order)
  // SL    = max(candle low/high, close ∓ SWING_REV_MIN_RISK_ATR × ATR14)
  //         so a tiny candle body doesn't create an unrealistically huge R:R
  // Target = nearest major S/R beyond entry
  const atrFloor   = atr ? config.SWING_REV_MIN_RISK_ATR * atr : 0;
  const rawSlBull  = candles[i].low;
  const rawSlBear  = candles[i].high;
  // Apply ATR floor
  const slBull     = Math.min(rawSlBull, close - atrFloor);
  const slBear     = Math.max(rawSlBear, close + atrFloor);
  const riskBull   = close - slBull;
  const riskBear   = slBear - close;

  // Nearest major resistance above = bull target
  const targetBull = pivotR.find(l => l.major && l.price > close)
                  || dynR.find(l => l.price > close)
                  || null;
  // Nearest major support below = bear target
  const targetBear = pivotS.find(l => l.major && l.price < close)
                  || dynS.find(l => l.price < close)
                  || null;

  const rrBull = targetBull && riskBull > 0
    ? (targetBull.price - close) / riskBull : null;
  const rrBear = targetBear && riskBear > 0
    ? (close - targetBear.price) / riskBear : null;

  return {
    bullish: { ..._score(bullSignals), sl: slBull, target: targetBull ? targetBull.price : null, rr: rrBull },
    bearish: { ..._score(bearSignals), sl: slBear, target: targetBear ? targetBear.price : null, rr: rrBear },
    trend: priorTrend,
  };
}

function _score(signals) {
  const fired = signals.filter(s => s.fired);
  // Need at least 2 genuinely positive signals (not just penalties)
  if (fired.filter(s => s.points > 0).length < 2) {
    return { score: 0, grade: 'LOW', signals };
  }
  // points can be negative (ADX strong trend, tide opposing) — sum them all
  const raw   = fired.reduce((sum, s) => sum + s.points, 0);
  const score = Math.min(100, Math.max(0, raw));
  return { score, grade: _grade(score), signals };
}

function _grade(score) {
  if (score >= 65) return 'HIGH';     // HIGH >= 65
  if (score >= 45) return 'MODERATE'; // MODERATE >= 45
  return 'LOW';
}

function _empty() {
  return {
    bullish: { score: 0, grade: 'LOW', signals: [] },
    bearish: { score: 0, grade: 'LOW', signals: [] },
    trend: 'SIDEWAYS',
  };
}

module.exports = { reversalConfluence, REVERSAL_MODEL_VERSION };
