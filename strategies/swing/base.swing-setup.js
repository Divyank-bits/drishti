/**
 * @file base.swing-setup.js
 * @description Phase 7/8.1: abstract base class for swing setup plugins.
 *              Also exports shared helpers used by all setups:
 *              hatAt, hatDetail, targetFor, riskReward.
 */

'use strict';

const config = require('../../config');
const { tideAt } = require('../../analysis/features');
const { crossedAbove, crossedBelow } = require('../../analysis/swing-indicators');

// ── Abstract base ─────────────────────────────────────────────────────────────

class BaseSwingSetup {
  /** Unique kebab-case identifier — override in subclass */
  get id()        { throw new Error(`${this.constructor.name} must implement id`); }
  /** Human-readable name — override in subclass */
  get name()      { throw new Error(`${this.constructor.name} must implement name`); }
  /** Source reference string e.g. 'PAPA #5/#6' */
  get sourceRef() { throw new Error(`${this.constructor.name} must implement sourceRef`); }
  /** Array of supported directions: ['LONG','SHORT'] */
  get directions(){ return ['LONG', 'SHORT']; }

  /**
   * Template method — calls _evaluate(ctx), then stamps asOf and riskReward.
   * Subclasses must implement _evaluate(), not evaluate().
   */
  evaluate(ctx) {
    const result = this._evaluate(ctx);
    const { daily, i } = ctx;
    result.asOf = (daily[i] && daily[i].date) ? daily[i].date : null;
    if (result.stopLoss !== null && result.target !== null && daily[i]) {
      result.riskReward = riskReward(daily[i].close, result.stopLoss, result.target, result.direction);
    }
    return result;
  }

  /**
   * Subclass implementation — evaluates the setup at bar i.
   * @param {{ daily: Array, features: object, i: number, direction: 'LONG'|'SHORT' }} ctx
   * @returns {object} — Setup Result Shape
   */
  _evaluate(ctx) {  // eslint-disable-line no-unused-vars
    throw new Error(`${this.constructor.name} must implement _evaluate()`);
  }

  /** Builds a skeleton result. Subclasses fill in state/rows/stop/target. */
  _result(direction, { state = 'NONE', subtype = null, rows = [], stopLoss = null, target = null, blockedBy = null } = {}) {
    return {
      setupId:    this.id,
      setupName:  this.name,
      sourceRef:  this.sourceRef,
      direction,
      subtype,
      state,
      asOf:       null,  // stamped by evaluate() template method
      stopLoss,
      target,
      riskReward: null,  // stamped by evaluate() template method
      rows,
      blockedBy,
    };
  }
}

// ── Shared helpers ────────────────────────────────────────────────────────────

/**
 * Returns the tide, wave, and hat at bar i.
 * Tide (weekly): tideAt() → UP/FLAT_AFTER_DOWN → Buy; DOWN/FLAT_AFTER_UP → Sell.
 * Wave (daily):  Stochastic or RSI crossover within SWING_CROSSOVER_LOOKBACK bars.
 * @returns {{ tide: string, wave: 'BUY'|'SELL'|'NONE', hat: 'BULL'|'BEAR'|'NONE' }}
 */
function hatDetail(daily, features, i) {
  const tide = tideAt(daily, i);
  const tideBuy  = tide === 'UP' || tide === 'FLAT_AFTER_DOWN';
  const tideSell = tide === 'DOWN' || tide === 'FLAT_AFTER_UP';

  let waveBuy  = false;
  let waveSell = false;

  if (config.SWING_WAVE_OSCILLATOR === 'STOCH') {
    const { stochK, stochD } = features;
    const lookback = config.SWING_CROSSOVER_LOOKBACK;
    if (crossedAbove(stochK, stochD, i, lookback)) {
      const checkStart = Math.max(0, i - lookback - 2);
      for (let j = checkStart; j <= i; j++) {
        if (stochK[j] !== null && stochK[j] <= config.SWING_STOCH_OVERSOLD) { waveBuy = true; break; }
      }
    }
    if (crossedBelow(stochK, stochD, i, lookback)) {
      const checkStart = Math.max(0, i - lookback - 2);
      for (let j = checkStart; j <= i; j++) {
        if (stochK[j] !== null && stochK[j] >= config.SWING_STOCH_OVERBOUGHT) { waveSell = true; break; }
      }
    }
  } else {
    const rsi = features.rsi14;
    const lookback = config.SWING_CROSSOVER_LOOKBACK;
    const forty  = new Array(rsi.length).fill(40);
    const sixty  = new Array(rsi.length).fill(60);
    if (crossedAbove(rsi, forty,  i, lookback)) waveBuy  = true;
    if (crossedBelow(rsi, sixty,  i, lookback)) waveSell = true;
  }

  const wave = waveBuy ? 'BUY' : (waveSell ? 'SELL' : 'NONE');
  const hat  = (tideBuy && waveBuy) ? 'BULL' : (tideSell && waveSell) ? 'BEAR' : 'NONE';
  return { tide, wave, hat };
}

/**
 * Computes the Hat (Tide × Wave) at bar i.
 * Returns 'BULL' | 'BEAR' | 'NONE'.
 */
function hatAt(daily, features, i) {
  return hatDetail(daily, features, i).hat;
}

/**
 * Returns the nearest major level beyond the entry in the trade direction.
 * Returns null when no major level is found.
 *
 * @param {{ supports: Array, resistances: Array }} levels — from levelsAt
 * @param {number} entry — provisional entry price (close of signal bar)
 * @param {'LONG'|'SHORT'} direction
 * @returns {number|null}
 */
function targetFor(levels, entry, direction) {
  if (direction === 'LONG') {
    // Target = nearest major resistance above entry
    const candidates = levels.resistances.filter(l => l.major && l.price > entry);
    if (candidates.length === 0) return null;
    // Already sorted by distance from close (which ≈ entry)
    return candidates[0].price;
  } else {
    // Target = nearest major support below entry
    const candidates = levels.supports.filter(l => l.major && l.price < entry);
    if (candidates.length === 0) return null;
    return candidates[0].price;
  }
}

/**
 * Computes reward/risk ratio from a real entry price.
 * Returns null when any of entry, stop, or target is null/zero-risk.
 * @param {number|null} entry
 * @param {number}      stop
 * @param {number}      target
 * @param {'LONG'|'SHORT'} direction  (unused, kept for call-site compat)
 * @returns {number|null}
 */
function riskReward(entry, stop, target, direction) {  // eslint-disable-line no-unused-vars
  if (entry === null || stop === null || target === null) return null;
  const risk   = Math.abs(entry - stop);
  const reward = Math.abs(target - entry);
  if (risk === 0) return null;
  return reward / risk;
}

/** NA row factory for undefined course terms */
function naRow(id, label) {
  return { id, label, status: 'NA', detail: 'undefined in source material' };
}

module.exports = { BaseSwingSetup, hatAt, hatDetail, targetFor, riskReward, naRow };
