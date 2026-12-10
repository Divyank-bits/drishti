/**
 * @file session-minute-builder.js
 * @description Phase 12: builds 1-minute candles from live ticks, labelled by IST minute open
 *              ('YYYY-MM-DD HH:MM', same as intraday_candles). Pure — no I/O, no event bus.
 *
 *   - Ticks are bucketed by their exchange timestamp (ms), not the local clock.
 *   - Only ticks inside the regular session are used: 09:15:00.000–15:29:59.999 IST.
 *     Anything else (pre-open, post-close messages such as 15:40 / 16:00) is ignored.
 *   - A minute's candle closes on the first tick of a later minute; that tick is the next bar's
 *     open, which is the price the strategy fills at (same as the backtest's next-candle open).
 *   - finalize() closes the current bar without a new tick (used for the 15:29 bar at 15:30).
 *   - Each opened bar carries:
 *       partial   — the builder was (re)started after this minute began, so its open is unknown
 *       gapBefore — number of whole minutes with no ticks between the previous bar and this one
 */

'use strict';

const IST_OFFSET_MS = 330 * 60 * 1000;
const MINUTE_MS     = 60 * 1000;

/** IST wall-clock parts for an epoch ms. */
function istParts(ms) {
  const iso = new Date(ms + IST_OFFSET_MS).toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), label: `${iso.slice(0, 10)} ${iso.slice(11, 16)}` };
}

/** Epoch ms of an IST label 'YYYY-MM-DD HH:MM'. */
function labelToMs(label) {
  return Date.parse(`${label.slice(0, 10)}T${label.slice(11, 16)}:00.000Z`) - IST_OFFSET_MS;
}

class SessionMinuteBuilder {
  /**
   * @param {object} [opts]
   * @param {string} [opts.sessionOpen='09:15'] — first session minute (IST)
   * @param {string} [opts.sessionLast='15:29'] — last session minute (IST)
   * @param {number} [opts.startedAt=Date.now()] — when the builder began listening (ms)
   */
  constructor({ sessionOpen = '09:15', sessionLast = '15:29', startedAt = Date.now() } = {}) {
    this.sessionOpen = sessionOpen;
    this.sessionLast = sessionLast;
    this.current = null;
    this.lastClosedTs = null;
    this.ignored = { outOfSession: 0, outOfOrder: 0 };
    this.reset(startedAt);
  }

  /** Drops the bar in progress (e.g. after a reconnect); the next bar is partial if mid-minute. */
  reset(startedAt = Date.now()) {
    this.current = null;
    this.startedAt = startedAt;
  }

  inSession(ms) {
    const { hhmm } = istParts(ms);
    return hhmm >= this.sessionOpen && hhmm <= this.sessionLast;
  }

  /**
   * @param {number} ms — exchange timestamp of the tick
   * @param {number} price
   * @returns {{ closed: object|null, opened: object|null, ignored: string|null }}
   *   opened = { ts, open, partial, gapBefore }
   */
  onTick(ms, price) {
    const out = { closed: null, opened: null, ignored: null };
    if (!this.inSession(ms)) { this.ignored.outOfSession++; out.ignored = 'OUT_OF_SESSION'; return out; }
    const minuteStart = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
    const cur = this.current;

    if (cur && minuteStart === cur.startMs) {
      if (price > cur.high) cur.high = price;
      if (price < cur.low)  cur.low  = price;
      if (ms >= cur.lastMs) { cur.close = price; cur.lastMs = ms; }
      cur.ticks++;
      return out;
    }
    if (cur && minuteStart < cur.startMs) { this.ignored.outOfOrder++; out.ignored = 'OUT_OF_ORDER'; return out; }
    if (!cur && this.lastClosedTs && minuteStart <= labelToMs(this.lastClosedTs)) {
      this.ignored.outOfOrder++; out.ignored = 'OUT_OF_ORDER'; return out;
    }

    if (cur) out.closed = this._close();
    const label = istParts(minuteStart).label;
    let gapBefore = 0;
    if (this.lastClosedTs && this.lastClosedTs.slice(0, 10) === label.slice(0, 10)) {
      gapBefore = Math.round((minuteStart - labelToMs(this.lastClosedTs)) / MINUTE_MS) - 1;
    }
    const partial = this.startedAt > minuteStart;
    this.current = {
      ts: label, startMs: minuteStart, open: price, high: price, low: price, close: price,
      ticks: 1, lastMs: ms, partial, gapBefore,
    };
    out.opened = { ts: label, open: price, partial, gapBefore };
    return out;
  }

  /** Closes the bar in progress without waiting for the next tick. */
  finalize() {
    return this.current ? this._close() : null;
  }

  _close() {
    const { ts, open, high, low, close, ticks, partial, gapBefore } = this.current;
    this.current = null;
    this.lastClosedTs = ts;
    return { ts, open, high, low, close, ticks, partial, gapBefore };
  }
}

module.exports = { SessionMinuteBuilder, istParts, labelToMs, IST_OFFSET_MS };
