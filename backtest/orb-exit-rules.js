/**
 * @file orb-exit-rules.js
 * @description Phase 12 research: alternative ORB exit rules and entry filters for orb-optimize.js.
 *              Exit rules plug into simulateDay's opts.exitRule hook. "Profit" is measured on 1m
 *              CLOSES (no intrabar peaks); close-based exits fill at the next candle's open, resting
 *              targets fill inside the candle.
 *
 *   giveback   — once peak close profit ≥ activation (R, points or % of entry), exit when close
 *                profit ≤ (1 − givebackPct) × peak
 *   emaTrail   — once close profit ≥ activateR, exit when a 5-min candle closes beyond the 5-min EMA
 *   breakeven  — once close profit ≥ activateR, stop moves to entry ± offset (close-based)
 *   target     — limit order at entry ± k × risk
 */

'use strict';

const { toMin } = require('../strategies/orb/orb-setups');

const SESSION_OPEN_MIN = toMin('09:15');
const pad = (n) => String(n).padStart(2, '0');

// ── Exit rules ─────────────────────────────────────────────────────────────

/**
 * Give back a fraction of the peak open profit.
 * @param {{ activateR?:number, activatePts?:number, activatePct?:number, givebackPct:number }} p
 *        — one activation kind; activatePct is a percent of the entry price (0.20 → 0.20%)
 */
function giveback({ activateR = null, activatePts = null, activatePct = null, givebackPct }) {
  return ({ dir, entryPrice, risk }) => {
    const activation = activateR !== null ? activateR * risk
      : activatePct !== null ? (activatePct / 100) * entryPrice
      : activatePts;
    let peak = -Infinity;
    return {
      onClose(c) {
        const profit = dir * (c.close - entryPrice);
        peak = Math.max(peak, profit);
        if (peak >= activation && profit <= (1 - givebackPct) * peak) return 'GIVEBACK';
        return null;
      },
    };
  };
}

/**
 * Trail with a 5-minute EMA once the trade is up `activateR`.
 * @param {{ activateR:number, ema5:Map<string,{close:number, ema:number}> }} p — from build5mEma
 */
function emaTrail({ activateR, ema5 }) {
  return ({ dir, entryPrice, risk }) => {
    let armed = false;
    return {
      onClose(c) {
        if (dir * (c.close - entryPrice) >= activateR * risk) armed = true;
        const bar = ema5.get(c.ts);
        if (armed && bar && dir * (bar.close - bar.ema) < 0) return 'EMA_TRAIL';
        return null;
      },
    };
  };
}

/**
 * Move the stop to entry ± offset once the trade is up `activateR` on a close.
 * @param {{ activateR:number, offsetPts:number }} p
 */
function breakeven({ activateR, offsetPts }) {
  return ({ dir, entryPrice, risk }) => {
    const level = entryPrice + dir * offsetPts;
    let armed = false;
    return {
      onClose(c) {
        if (armed && dir * (c.close - level) < 0) return 'BREAKEVEN';
        if (dir * (c.close - entryPrice) >= activateR * risk) armed = true;
        return null;
      },
    };
  };
}

/**
 * Resting limit target at entry ± r × risk. Fills at the target, or at the open when the
 * candle opens beyond it.
 * @param {{ r:number }} p
 */
function target({ r }) {
  return ({ dir, entryPrice, risk }) => {
    const level = entryPrice + dir * r * risk;
    return {
      intrabar(c) {
        if (dir === 1 && c.high >= level)  return { price: Math.max(c.open, level), reason: 'TARGET' };
        if (dir === -1 && c.low <= level) return { price: Math.min(c.open, level), reason: 'TARGET' };
        return null;
      },
    };
  };
}

const RULE_BUILDERS = { GIVEBACK: giveback, BREAKEVEN: breakeven, TARGET: target };

/**
 * Builds a per-setup exit rule from a config map such as config.ORB_FORWARD_EXITS:
 * { A: { rule: 'GIVEBACK', activatePct: 0.2, givebackPct: 0.5 }, B: null, C: null }.
 * Setups mapped to null keep the baseline exit (OR stop / 15:29).
 * @returns {function|null} exitRule factory for simulateDay / the live runner
 */
function exitRuleFromConfig(map) {
  const bySetup = {};
  for (const [setup, spec] of Object.entries(map || {})) {
    if (!spec) continue;
    const { rule, ...params } = spec;
    if (!RULE_BUILDERS[rule]) throw new Error(`[ORB] Unknown exit rule '${rule}' for setup ${setup}`);
    bySetup[setup] = RULE_BUILDERS[rule](params);
  }
  if (Object.keys(bySetup).length === 0) return null;
  return (ctx) => (bySetup[ctx.setup] ? bySetup[ctx.setup](ctx) : null);
}

// ── Indicator inputs ───────────────────────────────────────────────────────

function emaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    if (ema === null) {
      ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period; // SMA seed
    } else {
      ema = values[i] * k + ema * (1 - k);
    }
    out[i] = ema;
  }
  return out;
}

/**
 * Aggregates 1m candles into session-aligned 5m candles (09:15–09:19, 09:20–09:24, …) and
 * computes a continuous EMA of 5m closes across days.
 * @param {Array} candles — 1m candles, ascending
 * @param {number} [period=9]
 * @returns {Map<string,{close:number, ema:number}>} keyed by the 5m bar's last minute label
 *          ('YYYY-MM-DD HH:MM', e.g. '… 09:19') — the 1m candle whose close completes the bar
 */
function build5mEma(candles, period = 9) {
  const bars = [];
  let cur = null;
  for (const c of candles) {
    const date = c.ts.slice(0, 10);
    const m = toMin(c.ts.slice(11, 16));
    const bucket = Math.floor((m - SESSION_OPEN_MIN) / 5);
    const key = `${date}|${bucket}`;
    if (!cur || cur.key !== key) {
      const endMin = SESSION_OPEN_MIN + bucket * 5 + 4;
      cur = { key, endTs: `${date} ${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)}`, close: c.close };
      bars.push(cur);
    }
    cur.close = c.close;
  }
  const emas = emaSeries(bars.map((b) => b.close), period);
  const map = new Map();
  bars.forEach((b, i) => { if (emas[i] !== null) map.set(b.endTs, { close: b.close, ema: emas[i] }); });
  return map;
}

/**
 * For each trading date, the daily EMA of closes up to and including the PREVIOUS trading day.
 * @param {Array<{date:string, close:number}>} dailyCloses — ascending, one row per trading day
 * @param {number} [period=20]
 * @returns {Map<string, number>} date → previous day's EMA (dates without a full EMA are absent)
 */
function prevDailyEma(dailyCloses, period = 20) {
  const emas = emaSeries(dailyCloses.map((d) => d.close), period);
  const map = new Map();
  for (let i = 1; i < dailyCloses.length; i++) {
    if (emas[i - 1] !== null) map.set(dailyCloses[i].date, emas[i - 1]);
  }
  return map;
}

module.exports = {
  giveback, emaTrail, breakeven, target, exitRuleFromConfig, build5mEma, prevDailyEma, emaSeries,
};
