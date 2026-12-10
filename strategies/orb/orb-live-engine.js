/**
 * @file orb-live-engine.js
 * @description Phase 12: one trading day of the ORB setups driven bar by bar, for the live paper
 *              runner. Pure — no I/O. Uses the same setup machines (orb-setups.js) and trade
 *              management (orb-position.js) as backtest/orb-backtester.js, in the same order:
 *
 *     onBarClose(c)        — completed 1m candle: feeds setups that have not signalled, then
 *                            open positions (OR stop / exit rules on the close)
 *     onBarOpen(ts, price) — first price of the next minute: fills signalled entries and
 *                            pending exits at that price; squares off at ORB_EOD_EXIT
 *     endOfDay(last)       — after the last session candle: unsignalled setups end, a signal
 *                            with no fill bar is skipped, a still-open trade exits at the last close
 *
 *   Replaying a day's candles as onBarOpen(c.ts, c.open) + onBarClose(c) gives exactly the
 *   trades of simulateDay() on the same candles (checked in tests/test-phase12.js).
 *   Every method returns a list of events: { type, setup, ts, … } with type one of
 *   SETUP_STATE, SIGNAL, ENTRY, SKIPPED, EXIT_PENDING, EXIT.
 */

'use strict';

const config = require('../../config');
const { createSetup, SETUP_IDS, toMin, candleMin } = require('./orb-setups');
const { OrbPosition, entryRisk } = require('./orb-position');

class OrbLiveEngine {
  /**
   * @param {object} p
   * @param {string} p.date — 'YYYY-MM-DD'
   * @param {string[]} [p.setups]
   * @param {number} [p.costPoints]
   * @param {string} [p.eodExit]
   * @param {function} [p.exitRule] — per-trade factory (backtest/orb-exit-rules.js)
   * @param {object} [p.setupOverrides] — { A: {…}, … }
   */
  constructor({ date, setups = SETUP_IDS, costPoints = config.ORB_COST_POINTS, eodExit = config.ORB_EOD_EXIT,
    exitRule = null, setupOverrides = {} }) {
    this.date       = date;
    this.costPoints = costPoints;
    this.eodMin     = toMin(eodExit);
    this.exitRule   = exitRule;
    this.lastClose  = null;
    this.ended      = false;
    this.slots = setups.map((id) => ({
      id,
      machine:     createSetup(id, setupOverrides[id]),
      signal:      null,
      signalClose: null,
      position:    null,
      skipped:     null,
    }));
  }

  /** First price of the minute `ts`. */
  onBarOpen(ts, price) {
    const events = [];
    for (const s of this.slots) {
      if (s.signal && !s.position && !s.skipped) {
        if (toMin(ts.slice(11, 16)) >= this.eodMin) {
          s.skipped = 'NO_FILL_CANDLE';
        } else if (entryRisk(s.signal, price) <= 0) {
          s.skipped = 'ENTRY_BEYOND_STOP';
        } else {
          s.position = new OrbPosition({
            date: this.date, setup: s.machine.summary(), signal: s.signal, entryTs: ts, entryPrice: price,
            costPoints: this.costPoints, eodMin: this.eodMin, exitRule: this.exitRule,
          });
          events.push({ type: 'ENTRY', setup: s.id, ts, trade: { ...s.position.trade } });
          continue;
        }
        events.push({ type: 'SKIPPED', setup: s.id, ts, reason: s.skipped });
      } else if (s.position && s.position.isOpen) {
        const closed = s.position.onBarOpen(ts, price);
        if (closed) events.push({ type: 'EXIT', setup: s.id, ts, trade: { ...closed } });
      }
    }
    return events;
  }

  /** Completed session candle { ts, open, high, low, close }. */
  onBarClose(c) {
    const events = [];
    if (candleMin(c) > this.eodMin) return events;
    this.lastClose = c;
    for (const s of this.slots) {
      if (!s.signal) {
        const before = s.machine.state;
        const sig = s.machine.onCandle(c);
        if (s.machine.state !== before) {
          events.push({ type: 'SETUP_STATE', setup: s.id, ts: c.ts, from: before, to: s.machine.state, reason: s.machine.reason });
        }
        if (sig) {
          s.signal = sig;
          s.signalClose = c.close;
          events.push({ type: 'SIGNAL', setup: s.id, ts: c.ts, direction: sig.direction, stopLevel: sig.stopLevel, close: c.close });
        }
      } else if (s.position && s.position.state === 'OPEN') {
        const r = s.position.onCandleClose(c);
        if (r && r.pendingExit) events.push({ type: 'EXIT_PENDING', setup: s.id, ts: c.ts, reason: r.pendingExit });
        else if (r) events.push({ type: 'EXIT', setup: s.id, ts: c.ts, trade: { ...r } });
      }
    }
    return events;
  }

  /** Session over: settle anything still open, as the backtester does when data ends. */
  endOfDay() {
    const events = [];
    if (this.ended) return events;
    this.ended = true;
    for (const s of this.slots) {
      if (!s.signal) {
        const before = s.machine.state;
        s.machine.end();
        if (s.machine.state !== before) {
          events.push({ type: 'SETUP_STATE', setup: s.id, ts: this.lastClose ? this.lastClose.ts : null, from: before, to: s.machine.state, reason: s.machine.reason });
        }
      } else if (!s.position && !s.skipped) {
        s.skipped = 'NO_FILL_CANDLE';
        events.push({ type: 'SKIPPED', setup: s.id, ts: this.lastClose ? this.lastClose.ts : null, reason: s.skipped });
      } else if (s.position && s.position.isOpen && this.lastClose) {
        const closed = s.position.endOfData(this.lastClose);
        events.push({ type: 'EXIT', setup: s.id, ts: this.lastClose.ts, trade: { ...closed } });
      }
    }
    return events;
  }

  /** Day row per setup, shaped like the backtester's `day` records. */
  dayRows() {
    return this.slots.map((s) => {
      const { signal, ...summary } = s.machine.summary();
      return { date: this.date, ...summary, ...(s.skipped ? { skipped: s.skipped } : {}) };
    });
  }

  /** Current view for the UI: per setup state, signal, trade and open P&L at `ltp`. */
  snapshot(ltp = null) {
    return this.slots.map((s) => {
      const { signal, ...summary } = s.machine.summary();
      const p = s.position;
      return {
        ...summary,
        signal,
        signalClose: s.signalClose,
        skipped: s.skipped,
        trade: p ? { ...p.trade, status: p.state } : null,
        openPts: p && p.isOpen && ltp !== null ? p.unrealisedPts(ltp) : null,
      };
    });
  }

  /** Replays completed candles (oldest first): bar open then bar close for each. */
  replay(candles) {
    const events = [];
    for (const c of candles) {
      events.push(...this.onBarOpen(c.ts, c.open), ...this.onBarClose(c));
    }
    return events;
  }
}

module.exports = { OrbLiveEngine };
