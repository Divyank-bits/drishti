/**
 * @file orb-setups.js
 * @description Phase 12: per-day signal state machines for the three NIFTY Opening Range
 *              Breakout setups. Each machine is fed completed 1-minute candles in order
 *              (onCandle) and emits at most one entry signal per day. Pure — no I/O, so the
 *              same machines can be driven by the backtester or by a live 1m candle feed.
 *
 *   A  60-min first breakout : OR 09:15–10:14, range > 0.5%, first close outside OR.
 *   B  30-min retest         : OR 09:15–09:44, range ≤ 0.5%, breakout → close back inside →
 *                              close beyond the same side, within 60 min of the breakout.
 *                              An opposite-side close or an expired window ends B for the day.
 *   C  5-min reversal        : OR 09:15–09:19, no filter, breakout one side → close beyond
 *                              the other side; trade the reversal.
 *
 * Fill model: a signal on a candle's close fills at the next candle's open, so every
 * time cutoff is checked against that fill time (signal candle minute + 1).
 * Invalid state transitions throw.
 */

'use strict';

const config = require('../../config');

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const candleMin = (c) => toMin(c.ts.slice(11, 16));
const round6 = (x) => Math.round(x * 1e6) / 1e6;

const TRANSITIONS = {
  A: {
    WAITING_OR: ['ARMED', 'FILTERED', 'DATA_GAP'],
    ARMED:      ['SIGNALLED', 'EXPIRED'],
  },
  B: {
    WAITING_OR:  ['ARMED', 'FILTERED', 'DATA_GAP'],
    ARMED:       ['BROKEN_OUT', 'EXPIRED'],
    BROKEN_OUT:  ['PULLED_BACK', 'DONE_FOR_DAY'],
    PULLED_BACK: ['SIGNALLED', 'DONE_FOR_DAY'],
  },
  C: {
    WAITING_OR: ['ARMED', 'DATA_GAP'],
    ARMED:      ['BROKEN_OUT', 'EXPIRED'],
    BROKEN_OUT: ['SIGNALLED', 'EXPIRED'],
  },
};

class OrbSetup {
  /**
   * @param {'A'|'B'|'C'} id
   * @param {object} params — { orStart, orEnd, rangeFilter, entryCutoff, retestWindowMin, minCoverage }
   */
  constructor(id, params) {
    if (!TRANSITIONS[id]) throw new Error(`[ORB] Unknown setup id: ${id}`);
    this.id     = id;
    this.params = params;
    this.state  = 'WAITING_OR';
    this.reason = null;

    this._orStart  = toMin(params.orStart);
    this._orEnd    = toMin(params.orEnd);
    this._cutoff   = toMin(params.entryCutoff);

    this.dayOpen   = null;
    this.orHigh    = -Infinity;
    this.orLow     = Infinity;
    this.orCandles = 0;
    this.rangePct  = null;

    this.breakoutTs   = null;
    this.breakoutSide = null;   // 'UP' | 'DOWN'
    this.pullbackTs   = null;
    this.signal       = null;
  }

  get isTerminal() {
    return !TRANSITIONS[this.id][this.state];
  }

  _to(next, reason = null) {
    const allowed = TRANSITIONS[this.id][this.state] || [];
    if (!allowed.includes(next)) {
      throw new Error(`[ORB-${this.id}] Invalid transition ${this.state} → ${next}`);
    }
    this.state  = next;
    this.reason = reason;
  }

  /** 'UP' (close > OR high), 'DOWN' (close < OR low) or 'IN'. */
  _side(close) {
    if (close > this.orHigh) return 'UP';
    if (close < this.orLow)  return 'DOWN';
    return 'IN';
  }

  _finalizeOr() {
    if (this.dayOpen === null) return this._to('DATA_GAP', 'NO_OPEN_CANDLE');
    const expected = this._orEnd - this._orStart + 1;
    if (this.orCandles / expected < this.params.minCoverage) return this._to('DATA_GAP', 'OR_COVERAGE');

    this.rangePct = round6(((this.orHigh - this.orLow) / this.dayOpen) * 100);
    const f = this.params.rangeFilter;
    if (f) {
      const pass = f.op === 'GT' ? this.rangePct > f.pct : this.rangePct <= f.pct;
      if (!pass) return this._to('FILTERED', f.op === 'GT' ? 'RANGE_TOO_SMALL' : 'RANGE_TOO_LARGE');
    }
    this._to('ARMED');
  }

  _emit(direction, c) {
    this._to('SIGNALLED');
    this.signal = {
      setup:       this.id,
      direction,
      signalTs:    c.ts,
      signalClose: c.close,
      orHigh:      this.orHigh,
      orLow:       this.orLow,
      stopLevel:   direction === 'LONG' ? this.orLow : this.orHigh,
    };
    return this.signal;
  }

  /**
   * Feeds one completed 1-minute candle. Returns the entry signal on the candle that
   * triggers it, otherwise null.
   * @param {{ ts:string, open:number, high:number, low:number, close:number }} c
   */
  onCandle(c) {
    if (this.isTerminal) return null;
    const m = candleMin(c);

    if (this.state === 'WAITING_OR') {
      if (m < this._orStart) return null;
      if (m <= this._orEnd) {
        if (m === this._orStart) this.dayOpen = c.open;
        this.orHigh = Math.max(this.orHigh, c.high);
        this.orLow  = Math.min(this.orLow, c.low);
        this.orCandles++;
        return null;
      }
      this._finalizeOr();
      if (this.state !== 'ARMED') return null;
    }
    return this._step(c, m);
  }

  /** Closes the day: any machine still waiting is moved to its terminal state. */
  end() {
    if (this.isTerminal) return;
    if (this.state === 'WAITING_OR') return this._to('DATA_GAP', 'OR_INCOMPLETE');
    this._endOpenState();
  }

  summary() {
    return {
      setup:        this.id,
      state:        this.state,
      reason:       this.reason,
      dayOpen:      this.dayOpen,
      orHigh:       Number.isFinite(this.orHigh) ? this.orHigh : null,
      orLow:        Number.isFinite(this.orLow) ? this.orLow : null,
      rangePct:     this.rangePct,
      orCandles:    this.orCandles,
      breakoutTs:   this.breakoutTs,
      breakoutSide: this.breakoutSide,
      pullbackTs:   this.pullbackTs,
      signal:       this.signal,
    };
  }
}

/** Setup A — first close outside the 60-minute range, fill before entryCutoff. */
class SetupA extends OrbSetup {
  _step(c, m) {
    if (m + 1 >= this._cutoff) { this._to('EXPIRED', 'NO_BREAKOUT'); return null; }
    const side = this._side(c.close);
    if (side === 'UP')   return this._emit('LONG', c);
    if (side === 'DOWN') return this._emit('SHORT', c);
    return null;
  }

  _endOpenState() {
    this._to('EXPIRED', 'NO_BREAKOUT');
  }
}

/** Setup B — breakout, pullback inside, retest close beyond the same side. */
class SetupB extends OrbSetup {
  _step(c, m) {
    const fill = m + 1;
    const side = this._side(c.close);

    if (this.state === 'ARMED') {
      if (fill >= this._cutoff) { this._to('EXPIRED', 'NO_BREAKOUT'); return null; }
      if (side !== 'IN') {
        this._to('BROKEN_OUT');
        this.breakoutTs   = c.ts;
        this.breakoutSide = side;
        this._t0 = m;
      }
      return null;
    }

    // BROKEN_OUT or PULLED_BACK
    if (fill > this._t0 + this.params.retestWindowMin) { this._to('DONE_FOR_DAY', 'RETEST_WINDOW_EXPIRED'); return null; }
    if (fill >= this._cutoff)                          { this._to('DONE_FOR_DAY', 'MAX_ENTRY_TIME'); return null; }
    if (side !== 'IN' && side !== this.breakoutSide)   { this._to('DONE_FOR_DAY', 'OPPOSITE_BREAK'); return null; }

    if (this.state === 'BROKEN_OUT') {
      if (side === 'IN') {
        this._to('PULLED_BACK');
        this.pullbackTs = c.ts;
      }
      return null;
    }
    if (side === this.breakoutSide) return this._emit(side === 'UP' ? 'LONG' : 'SHORT', c);
    return null;
  }

  _endOpenState() {
    if (this.state === 'ARMED') this._to('EXPIRED', 'NO_BREAKOUT');
    else this._to('DONE_FOR_DAY', 'DAY_ENDED');
  }
}

/** Setup C — breakout one side, then a close beyond the opposite side; trade the reversal. */
class SetupC extends OrbSetup {
  _step(c, m) {
    const side = this._side(c.close);

    if (this.state === 'ARMED') {
      if (m + 1 >= this._cutoff) { this._to('EXPIRED', 'NO_BREAKOUT'); return null; }
      if (side !== 'IN') {
        this._to('BROKEN_OUT');
        this.breakoutTs   = c.ts;
        this.breakoutSide = side;
      }
      return null;
    }

    // BROKEN_OUT
    if (m + 1 >= this._cutoff) { this._to('EXPIRED', 'NO_REVERSAL'); return null; }
    if (this.breakoutSide === 'UP' && side === 'DOWN') return this._emit('SHORT', c);
    if (this.breakoutSide === 'DOWN' && side === 'UP') return this._emit('LONG', c);
    return null;
  }

  _endOpenState() {
    this._to('EXPIRED', this.state === 'ARMED' ? 'NO_BREAKOUT' : 'NO_REVERSAL');
  }
}

const CLASSES = { A: SetupA, B: SetupB, C: SetupC };

/**
 * Builds a fresh setup machine for one trading day.
 * @param {'A'|'B'|'C'} id
 * @param {object} [overrides] — any of orEnd, rangeFilter, entryCutoff, retestWindowMin, minCoverage
 */
function createSetup(id, overrides = {}) {
  const Cls = CLASSES[id];
  if (!Cls) throw new Error(`[ORB] Unknown setup id: ${id}`);
  return new Cls(id, {
    orStart:     config.ORB_SESSION_OPEN,
    minCoverage: config.ORB_MIN_OR_COVERAGE,
    ...config.ORB_SETUPS[id],
    ...overrides,
  });
}

module.exports = { createSetup, TRANSITIONS, SETUP_IDS: Object.keys(CLASSES), toMin, candleMin };
