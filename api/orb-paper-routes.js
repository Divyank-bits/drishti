/**
 * @file orb-paper-routes.js
 * @description Phase 12: JSON API for the live ORB paper runner (orb-paper.js), mounted at
 *              /api/orb/paper. Reads only — the runner is the single writer.
 *
 *   GET /api/orb/paper/status        — runner heartbeat (feed, current bar, setup states, open P&L);
 *                                      online = heartbeat younger than 10 s
 *   GET /api/orb/paper/day?date      — that day's live candles, setup day rows, trades, events, reconcile
 *   GET /api/orb/paper/history       — all paper trades for the forward version, summary, equity,
 *                                      per-day results and reconcile outcomes
 *   Optional ?version= on each (default config.ORB_FORWARD_VERSION).
 */

'use strict';

const express = require('express');
const config  = require('../config');
const { getPaperStore } = require('../journal/orb-paper-store');
const { summarize, equityCurve } = require('../backtest/orb-report');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION_RE = /^[\w.-]{1,40}$/;
const ONLINE_MS = 10000;

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [OrbPaperAPI] [${level}] ${msg}`);
}

class BadRequest extends Error {}

function versionOf(req) {
  const v = req.query.version === undefined ? config.ORB_FORWARD_VERSION : String(req.query.version);
  if (!VERSION_RE.test(v)) throw new BadRequest('invalid version');
  return v;
}

const todayIst = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

/** Day rows + trades → one record per setup, shaped like /api/orb/day setups. */
function setupRecords(days, trades) {
  const bySetup = Object.fromEntries(trades.map((t) => [t.setup, t]));
  return Object.fromEntries(days.map((d) => [d.setup, { ...d, trade: bySetup[d.setup] || null }]));
}

function buildStatus(store, version, nowMs = Date.now()) {
  const s = store.getStatus();
  const online = !!s && s.phase !== 'STOPPED' && nowMs - Date.parse(s.savedAt) < ONLINE_MS;
  return {
    version, today: todayIst(), online,
    exitConfig: config.ORB_FORWARD_EXITS,
    costPoints: config.ORB_PAPER_COST_POINTS,
    status: s && s.version === version ? s : null,
  };
}

function buildDay(store, version, date) {
  const symbol = config.ORB_PAPER_SYMBOL;
  const trades = store.trades(version, date, date);
  return {
    date, version, symbol,
    candles: store.liveCandles(symbol, date),
    setups: setupRecords(store.days(date, version), trades),
    events: store.events(date, version),
    reconcile: store.getReconcile(date, version),
  };
}

function buildHistory(store, version) {
  const trades = store.trades(version);
  const closed = trades.filter((t) => t.status === 'CLOSED');
  const byDate = new Map();
  for (const t of trades) {
    const d = byDate.get(t.date) || { date: t.date, trades: 0, netPts: 0, open: 0 };
    d.trades++;
    if (t.status === 'CLOSED') d.netPts = Math.round((d.netPts + t.netPts) * 100) / 100;
    else d.open++;
    byDate.set(t.date, d);
  }
  const reconciles = store.listReconciles(version).map((r) => ({ date: r.date, ok: r.ok, summary: r.summary }));
  for (const r of reconciles) if (!byDate.has(r.date)) byDate.set(r.date, { date: r.date, trades: 0, netPts: 0, open: 0 });
  const recBy = new Map(reconciles.map((r) => [r.date, r]));
  return {
    version,
    summary: {
      combined: summarize(closed),
      ...Object.fromEntries(['A', 'B', 'C'].map((id) => [id, summarize(closed.filter((t) => t.setup === id))])),
    },
    equity: equityCurve(closed),
    days: [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((d) => ({ ...d, reconcileOk: recBy.has(d.date) ? recBy.get(d.date).ok : null })),
    trades: trades.slice().reverse(),
    reconciles,
  };
}

const router = express.Router();

function handle(fn) {
  return (req, res) => {
    try {
      res.json(fn(req));
    } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
      log('ERROR', `${req.method} ${req.originalUrl} failed: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  };
}

router.get('/status', handle((req) => buildStatus(getPaperStore(), versionOf(req))));

router.get('/day', handle((req) => {
  const date = req.query.date === undefined ? todayIst() : String(req.query.date);
  if (!DATE_RE.test(date)) throw new BadRequest('date must be YYYY-MM-DD');
  return buildDay(getPaperStore(), versionOf(req), date);
}));

router.get('/history', handle((req) => buildHistory(getPaperStore(), versionOf(req))));

module.exports = { router, buildStatus, buildDay, buildHistory, BadRequest };
