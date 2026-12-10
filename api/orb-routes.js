/**
 * @file orb-routes.js
 * @description Phase 12: JSON API for the ORB backtest UI, mounted at /api/orb.
 *
 *   GET /api/orb/meta                       — symbols with 1m data, setup windows, default cost
 *   GET /api/orb/results?symbol&cost&setups&directions&from&to&weekdays
 *                                           — filtered trades, summaries, breakdowns, equity, day list
 *   GET /api/orb/day?symbol&date&cost       — one day's 1m candles + every setup's day record / trade
 *   /api/orb/paper/*                        — live paper runner (api/orb-paper-routes.js)
 *
 * The backtest runs once per symbol at zero cost and is cached until the stored candles change;
 * cost and filters are applied per request (cost only moves net points and R).
 */

'use strict';

const express = require('express');
const config  = require('../config');
const { getStore }    = require('../data/intraday-candles');
const { runBacktest } = require('../backtest/orb-backtester');
const { SETUP_IDS }   = require('../strategies/orb/orb-setups');
const {
  summarize, breakdowns, dayOutcomes, applyCost, equityCurve,
} = require('../backtest/orb-report');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [OrbApi] [${level}] ${msg}`);
}

const DIRECTIONS = ['LONG', 'SHORT'];
const DATE_RE    = /^\d{4}-\d{2}-\d{2}$/;
const weekdayOf  = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

// ── Base backtest cache ────────────────────────────────────────────────────

const cache = new Map(); // symbol → { version, trades, days, dates }

/**
 * Zero-cost backtest of every setup for `symbol`, recomputed only when the stored data changes.
 * @returns {{ trades:Array, days:Array, dates:string[] }|null} null when the symbol has no data
 */
function getBase(symbol, store = getStore()) {
  const info = store.symbols().find((s) => s.symbol === symbol);
  if (!info) return null;
  const version = `${info.candles}|${info.last}`;
  const hit = cache.get(symbol);
  if (hit && hit.version === version) return hit;

  const t0 = Date.now();
  const entry = { version, ...buildBase(store.getRange(symbol, info.first.slice(0, 10), info.last.slice(0, 10))) };
  cache.set(symbol, entry);
  log('INFO', `${symbol}: backtest cached (${entry.trades.length} trades, ${entry.dates.length} days) in ${Date.now() - t0} ms`);
  return entry;
}

/** Zero-cost backtest of all setups over `candles`, with trade ids and the sorted date list. */
function buildBase(candles) {
  const { trades, days } = runBacktest(candles, { setups: SETUP_IDS, costPoints: 0 });
  trades.forEach((t) => { t.id = `${t.date}-${t.setup}`; });
  return { trades, days, dates: [...new Set(days.map((d) => d.date))].sort() };
}

// ── Query parsing ──────────────────────────────────────────────────────────

class BadRequest extends Error {}

function parseList(value, allowed, name, map = (x) => x) {
  if (value === undefined || value === '') return allowed;
  const items = String(value).split(',').map((s) => map(s.trim()));
  const bad = items.filter((x) => !allowed.includes(x));
  if (bad.length) throw new BadRequest(`Invalid ${name}: ${bad.join(',')} (allowed: ${allowed.join(',')})`);
  return [...new Set(items)];
}

function parseDate(value, name) {
  if (value === undefined || value === '') return null;
  if (!DATE_RE.test(value)) throw new BadRequest(`Invalid ${name}: ${value} (YYYY-MM-DD)`);
  return value;
}

function parseCost(value) {
  if (value === undefined || value === '') return config.ORB_COST_POINTS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 200) throw new BadRequest(`Invalid cost: ${value} (0–200 points)`);
  return n;
}

/**
 * Normalises /results query parameters.
 * @returns {{ symbol, cost, setups, directions, from, to, weekdays }}
 */
function parseResultsQuery(q) {
  return {
    symbol:     String(q.symbol || 'NIFTY').toUpperCase(),
    cost:       parseCost(q.cost),
    setups:     parseList(q.setups, SETUP_IDS, 'setups', (s) => s.toUpperCase()),
    directions: parseList(q.directions, DIRECTIONS, 'directions', (s) => s.toUpperCase()),
    from:       parseDate(q.from, 'from'),
    to:         parseDate(q.to, 'to'),
    weekdays:   parseList(q.weekdays, [0, 1, 2, 3, 4, 5, 6], 'weekdays', Number),
  };
}

// ── Result building (pure) ─────────────────────────────────────────────────

/**
 * Applies filters and cost to a cached base backtest.
 * @param {{ trades:Array, days:Array }} base
 * @param {object} p — from parseResultsQuery
 */
function buildResults(base, p) {
  const inDay = (date) =>
    (!p.from || date >= p.from) && (!p.to || date <= p.to) && p.weekdays.includes(weekdayOf(date));

  const days = base.days.filter((d) => p.setups.includes(d.setup) && inDay(d.date));
  const trades = applyCost(
    base.trades.filter((t) => p.setups.includes(t.setup) && p.directions.includes(t.direction) && inDay(t.date)),
    p.cost
  );

  const summary = {}, breakdown = {}, equity = {}, outcomes = {};
  for (const id of p.setups) {
    const t = trades.filter((x) => x.setup === id);
    summary[id]   = summarize(t);
    breakdown[id] = breakdowns(t);
    equity[id]    = equityCurve(t);
    outcomes[id]  = dayOutcomes(days.filter((d) => d.setup === id));
  }
  summary.combined   = summarize(trades);
  breakdown.combined = breakdowns(trades);
  equity.combined    = equityCurve(trades);

  // One row per trading date: each selected setup's outcome (trade id + net, or the no-trade reason)
  const tradeById = new Map(trades.map((t) => [t.id, t]));
  const dayRows = new Map();
  for (const d of days) {
    if (!dayRows.has(d.date)) dayRows.set(d.date, { date: d.date, setups: {} });
    const t = tradeById.get(`${d.date}-${d.setup}`);
    dayRows.get(d.date).setups[d.setup] = t
      ? { tradeId: t.id, direction: t.direction, netPts: t.netPts, exitReason: t.exitReason }
      : { state: d.state, reason: d.skipped || d.reason };
  }
  const dates = [...dayRows.keys()].sort();

  return {
    params: p,
    period: dates.length ? { from: dates[0], to: dates[dates.length - 1], tradingDays: dates.length } : null,
    summary,
    breakdowns: breakdown,
    equity,
    dayOutcomes: outcomes,
    trades: trades.sort((a, b) => (a.entryTs < b.entryTs ? -1 : a.entryTs > b.entryTs ? 1 : 0)),
    days: dates.map((d) => dayRows.get(d)),
  };
}

/**
 * One day's candles and per-setup records, cost applied to trades.
 */
function buildDay(base, candles, date, cost) {
  const i = base.dates.indexOf(date);
  const setups = {};
  for (const d of base.days.filter((x) => x.date === date)) {
    const t = base.trades.find((x) => x.date === date && x.setup === d.setup);
    setups[d.setup] = { ...d, trade: t ? applyCost([t], cost)[0] : null };
  }
  return {
    date,
    prevDate: i > 0 ? base.dates[i - 1] : null,
    nextDate: i >= 0 && i < base.dates.length - 1 ? base.dates[i + 1] : null,
    candles: candles.map((c) => ({ ts: c.ts, open: c.open, high: c.high, low: c.low, close: c.close })),
    setups,
  };
}

// ── Router ─────────────────────────────────────────────────────────────────

const router = express.Router();

function handle(fn) {
  return (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
      log('ERROR', `${req.method} ${req.originalUrl} failed: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  };
}

router.use('/paper', require('./orb-paper-routes').router);

router.get('/meta', handle((req, res) => {
  res.json({
    symbols:     getStore().symbols(),
    setups:      Object.fromEntries(SETUP_IDS.map((id) => [id, {
      orStart: config.ORB_SESSION_OPEN, ...config.ORB_SETUPS[id],
    }])),
    defaultCost: config.ORB_COST_POINTS,
    eodExit:     config.ORB_EOD_EXIT,
  });
}));

router.get('/results', handle((req, res) => {
  const p = parseResultsQuery(req.query);
  const base = getBase(p.symbol);
  if (!base) return res.status(404).json({ error: `No intraday candles for ${p.symbol}. Load them with sync-intraday.js (--upstox for NIFTY / BANKNIFTY / FINNIFTY, or --csv).` });
  res.json(buildResults(base, p));
}));

router.get('/day', handle((req, res) => {
  const symbol = String(req.query.symbol || 'NIFTY').toUpperCase();
  const date   = parseDate(req.query.date, 'date');
  if (!date) throw new BadRequest('date is required');
  const cost = parseCost(req.query.cost);
  const base = getBase(symbol);
  if (!base) return res.status(404).json({ error: `No intraday candles for ${symbol}` });
  if (!base.dates.includes(date)) return res.status(404).json({ error: `${date} is not a trading day in the ${symbol} data` });
  res.json(buildDay(base, getStore().getRange(symbol, date, date), date, cost));
}));

module.exports = { router, buildBase, buildResults, buildDay, parseResultsQuery, getBase, BadRequest };
