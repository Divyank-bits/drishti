/**
 * @file divergence.js
 * @description Phase 7: regular bullish/bearish divergence detection.
 *              Uses known pivot lows/highs only (no lookahead).
 *              Pure function — no I/O.
 */

'use strict';

const { pivotsKnownAt } = require('./swings');

// Minimum thresholds for a divergence to be meaningful
const MIN_PRICE_MOVE_PCT = 1.0;   // price must move >= 1% between pivots
const MIN_OSC_CHANGE     = 5.0;   // oscillator must disagree by >= 5 points
const MIN_BARS_APART     = 8;     // pivots must be at least 8 bars apart

/**
 * Detects regular divergence at bar i using known pivots and an oscillator series.
 *
 * Bullish: price makes a meaningfully lower pivot low while the oscillator makes
 *          a higher low at the same pivots (momentum recovering while price falls).
 * Bearish: price makes a meaningfully higher pivot high while the oscillator makes
 *          a lower high (momentum waning while price rises).
 *
 * Quality filters (prevent firing on noise):
 *   - Pivots must be at least MIN_BARS_APART bars apart
 *   - Price must move at least MIN_PRICE_MOVE_PCT% between pivots
 *   - Oscillator must disagree by at least MIN_OSC_CHANGE points
 *
 * @param {{ highs: Array, lows: Array }} pivots — from findPivots
 * @param {(number|null)[]} oscillator — index-aligned series (RSI or Stochastic %K)
 * @param {number} i
 * @param {'RSI'|'STOCH'} label — for the returned `on` field
 * @returns {{ bullish: boolean, bearish: boolean, on: string,
 *             bullP2Index: number|null, bullP2Price: number|null,
 *             bearP2Index: number|null, bearP2Price: number|null }}
 */
function detectDivergence(pivots, oscillator, i, label) {
  const knownLows  = pivotsKnownAt(pivots.lows,  i);
  const knownHighs = pivotsKnownAt(pivots.highs, i);

  let bullish = false, bullP2Index = null, bullP2Price = null;
  let bearish = false, bearP2Index = null, bearP2Price = null;

  // Bullish divergence: price meaningfully lower low, oscillator higher low
  if (knownLows.length >= 2) {
    const p2 = knownLows[knownLows.length - 1];  // most recent known low
    const p1 = knownLows[knownLows.length - 2];  // the one before

    const barsApart  = p2.index - p1.index;
    const osc2 = oscillator[p2.index];
    const osc1 = oscillator[p1.index];

    if (osc1 !== null && osc2 !== null && barsApart >= MIN_BARS_APART) {
      const pricePctMove = ((p1.price - p2.price) / p1.price) * 100;  // positive = price fell
      const oscChange    = osc2 - osc1;                                // positive = osc rose
      if (pricePctMove >= MIN_PRICE_MOVE_PCT && oscChange >= MIN_OSC_CHANGE) {
        bullish    = true;
        bullP2Index = p2.index;
        bullP2Price = p2.price;
      }
    }
  }

  // Bearish divergence: price meaningfully higher high, oscillator lower high
  if (knownHighs.length >= 2) {
    const p2 = knownHighs[knownHighs.length - 1];
    const p1 = knownHighs[knownHighs.length - 2];

    const barsApart  = p2.index - p1.index;
    const osc2 = oscillator[p2.index];
    const osc1 = oscillator[p1.index];

    if (osc1 !== null && osc2 !== null && barsApart >= MIN_BARS_APART) {
      const pricePctMove = ((p2.price - p1.price) / p1.price) * 100;  // positive = price rose
      const oscChange    = osc1 - osc2;                                // positive = osc fell
      if (pricePctMove >= MIN_PRICE_MOVE_PCT && oscChange >= MIN_OSC_CHANGE) {
        bearish    = true;
        bearP2Index = p2.index;
        bearP2Price = p2.price;
      }
    }
  }

  return { bullish, bearish, on: label, bullP2Index, bullP2Price, bearP2Index, bearP2Price };
}

module.exports = { detectDivergence };
