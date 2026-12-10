/**
 * @file orb-paper-executor.js
 * @description Phase 12: paper executor for the ORB runner (index points, no broker).
 *              Implements the OrderExecutor interface so a broker executor (Upstox / Kite) can
 *              replace it later without touching the runner. Fills at the price the engine
 *              chose (the next bar's open) — no extra slippage; cost is applied in points.
 */

'use strict';

const OrderExecutor = require('./order-executor');

class OrbPaperExecutor extends OrderExecutor {
  constructor() {
    super();
    this._seq = 0;
    this._orders = new Map();
  }

  /**
   * @param {Array<{ symbol:string, side:'BUY'|'SELL', qty:number, price:number, ts:string, tag?:string }>} legs
   * @returns {Promise<{ orderId:string, status:'FILLED', legs:Array }>}
   */
  async placeOrder(legs) {
    const orderId = `ORBP-${legs[0].ts.replace(/\D/g, '')}-${legs[0].tag || ''}-${++this._seq}`;
    const fill = { orderId, status: 'FILLED', legs: legs.map((l) => ({ ...l, fillPrice: l.price })) };
    this._orders.set(orderId, fill);
    return fill;
  }

  /**
   * @param {string} orderId
   * @param {{ price:number, ts:string }} at — exit price chosen by the engine
   */
  async exitOrder(orderId, at) {
    const entry = this._orders.get(orderId);
    const legs = entry ? entry.legs.map((l) => ({
      ...l, side: l.side === 'BUY' ? 'SELL' : 'BUY', price: at.price, fillPrice: at.price, ts: at.ts,
    })) : [];
    this._orders.delete(orderId);
    return { orderId, status: 'EXITED', legs };
  }

  /** Open P&L in points per unit at `ltp`. */
  computeUnrealisedPnl(fill, ltp) {
    return fill.legs.reduce((sum, l) => sum + (l.side === 'BUY' ? ltp - l.fillPrice : l.fillPrice - ltp) * l.qty, 0);
  }
}

module.exports = OrbPaperExecutor;
