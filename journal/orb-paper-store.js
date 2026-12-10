/**
 * @file orb-paper-store.js
 * @description Phase 12: drishti.db tables for the ORB live paper runner.
 *
 *   live_candles        — 1m candles built from live ticks (source 'WS') or backfilled from the
 *                         Upstox same-day REST endpoint after a gap/restart (source 'REST').
 *                         Kept apart from intraday_candles, which holds Upstox's official candles.
 *   orb_paper_days      — per date × version × setup: machine state, OR, skip reason
 *   orb_paper_trades    — per date × version × setup: the paper trade (status OPEN → CLOSED)
 *   orb_paper_events    — append-only journal; a replayed event is ignored (unique key),
 *                         so alerts fire once per real event
 *   orb_paper_status    — single-row heartbeat of the runner (feed, prices, engine snapshot)
 *   orb_paper_reconcile — end-of-day comparison of paper vs Upstox official candles/backtest
 */

'use strict';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS live_candles (
  symbol TEXT NOT NULL, ts TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  ticks INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, ts)
);
CREATE TABLE IF NOT EXISTS orb_paper_days (
  date TEXT NOT NULL, version TEXT NOT NULL, setup TEXT NOT NULL,
  state TEXT, reason TEXT, skipped TEXT, or_high REAL, or_low REAL, range_pct REAL,
  data TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (date, version, setup)
);
CREATE TABLE IF NOT EXISTS orb_paper_trades (
  date TEXT NOT NULL, version TEXT NOT NULL, setup TEXT NOT NULL,
  direction TEXT NOT NULL, status TEXT NOT NULL,
  signal_ts TEXT, signal_close REAL, entry_ts TEXT, entry_price REAL, stop_level REAL, risk_pts REAL,
  exit_ts TEXT, exit_price REAL, exit_reason TEXT, gross_pts REAL, net_pts REAL, r REAL,
  recovered INTEGER NOT NULL DEFAULT 0, order_id TEXT,
  data TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (date, version, setup)
);
CREATE TABLE IF NOT EXISTS orb_paper_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ukey TEXT NOT NULL UNIQUE,
  date TEXT NOT NULL, version TEXT NOT NULL, setup TEXT, type TEXT NOT NULL, ts TEXT,
  data TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orb_paper_events_date ON orb_paper_events (date, version);
CREATE TABLE IF NOT EXISTS orb_paper_status (
  id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orb_paper_reconcile (
  date TEXT NOT NULL, version TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (date, version)
);
`;

const nowIso = () => new Date().toISOString();

/**
 * @param {import('better-sqlite3').Database} db
 */
function createPaperStore(db) {
  db.exec(SCHEMA);

  const q = {
    upsertCandle: db.prepare(`
      INSERT INTO live_candles (symbol, ts, open, high, low, close, ticks, partial, source, updated_at)
      VALUES (@symbol, @ts, @open, @high, @low, @close, @ticks, @partial, @source, @updated_at)
      ON CONFLICT(symbol, ts) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low,
        close = excluded.close, ticks = excluded.ticks, partial = excluded.partial, source = excluded.source,
        updated_at = excluded.updated_at`),
    candles: db.prepare(`SELECT ts, open, high, low, close, ticks, partial, source FROM live_candles
      WHERE symbol = ? AND ts >= ? AND ts <= ? ORDER BY ts`),
    insertEvent: db.prepare(`INSERT OR IGNORE INTO orb_paper_events (ukey, date, version, setup, type, ts, data, created_at)
      VALUES (@ukey, @date, @version, @setup, @type, @ts, @data, @created_at)`),
    events: db.prepare('SELECT id, setup, type, ts, data, created_at FROM orb_paper_events WHERE date = ? AND version = ? ORDER BY id'),
    upsertDay: db.prepare(`
      INSERT INTO orb_paper_days (date, version, setup, state, reason, skipped, or_high, or_low, range_pct, data, updated_at)
      VALUES (@date, @version, @setup, @state, @reason, @skipped, @or_high, @or_low, @range_pct, @data, @updated_at)
      ON CONFLICT(date, version, setup) DO UPDATE SET state = excluded.state, reason = excluded.reason,
        skipped = excluded.skipped, or_high = excluded.or_high, or_low = excluded.or_low,
        range_pct = excluded.range_pct, data = excluded.data, updated_at = excluded.updated_at`),
    days: db.prepare('SELECT data FROM orb_paper_days WHERE date = ? AND version = ? ORDER BY setup'),
    upsertTrade: db.prepare(`
      INSERT INTO orb_paper_trades (date, version, setup, direction, status, signal_ts, signal_close, entry_ts,
        entry_price, stop_level, risk_pts, exit_ts, exit_price, exit_reason, gross_pts, net_pts, r, recovered,
        order_id, data, updated_at)
      VALUES (@date, @version, @setup, @direction, @status, @signal_ts, @signal_close, @entry_ts, @entry_price,
        @stop_level, @risk_pts, @exit_ts, @exit_price, @exit_reason, @gross_pts, @net_pts, @r, @recovered,
        @order_id, @data, @updated_at)
      ON CONFLICT(date, version, setup) DO UPDATE SET direction = excluded.direction, status = excluded.status,
        signal_ts = excluded.signal_ts, signal_close = excluded.signal_close, entry_ts = excluded.entry_ts,
        entry_price = excluded.entry_price, stop_level = excluded.stop_level, risk_pts = excluded.risk_pts,
        exit_ts = excluded.exit_ts, exit_price = excluded.exit_price, exit_reason = excluded.exit_reason,
        gross_pts = excluded.gross_pts, net_pts = excluded.net_pts, r = excluded.r,
        recovered = MAX(orb_paper_trades.recovered, excluded.recovered),
        order_id = COALESCE(orb_paper_trades.order_id, excluded.order_id),
        data = excluded.data, updated_at = excluded.updated_at`),
    trades: db.prepare(`SELECT data, status, recovered, signal_close, order_id FROM orb_paper_trades
      WHERE version = ? AND date >= ? AND date <= ? ORDER BY date, setup`),
    setStatus: db.prepare(`INSERT INTO orb_paper_status (id, data, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    status: db.prepare('SELECT data, updated_at FROM orb_paper_status WHERE id = 1'),
    saveReconcile: db.prepare(`INSERT INTO orb_paper_reconcile (date, version, data, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(date, version) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`),
    reconcile: db.prepare('SELECT data, created_at FROM orb_paper_reconcile WHERE date = ? AND version = ?'),
    reconciles: db.prepare('SELECT date, data, created_at FROM orb_paper_reconcile WHERE version = ? ORDER BY date'),
  };

  return {
    /** @param {object} c — { ts, open, high, low, close, ticks?, partial? } */
    upsertLiveCandle(symbol, c, source) {
      q.upsertCandle.run({
        symbol, ts: c.ts, open: c.open, high: c.high, low: c.low, close: c.close,
        ticks: c.ticks || 0, partial: c.partial ? 1 : 0, source, updated_at: nowIso(),
      });
    },

    liveCandles(symbol, date) {
      return q.candles.all(symbol, `${date} 00:00`, `${date} 23:59`).map((r) => ({ ...r, partial: !!r.partial }));
    },

    /**
     * Appends an engine/runner event once. Returns true when it was new.
     * @param {object} ev — { type, setup?, ts?, detail?, …data }
     */
    recordEvent(date, version, ev) {
      const { type, setup = null, ts = null } = ev;
      const detail = ev.to || ev.reason || '';
      const ukey = [date, version, setup || '-', type, ts || '-', detail].join('|');
      const info = q.insertEvent.run({
        ukey, date, version, setup, type, ts, data: JSON.stringify(ev), created_at: nowIso(),
      });
      return info.changes === 1;
    },

    events(date, version) {
      return q.events.all(date, version).map((r) => ({ ...JSON.parse(r.data), id: r.id, createdAt: r.created_at }));
    },

    upsertDay(version, row) {
      q.upsertDay.run({
        date: row.date, version, setup: row.setup, state: row.state, reason: row.reason || null,
        skipped: row.skipped || null, or_high: row.orHigh, or_low: row.orLow, range_pct: row.rangePct,
        data: JSON.stringify(row), updated_at: nowIso(),
      });
    },

    days(date, version) {
      return q.days.all(date, version).map((r) => JSON.parse(r.data));
    },

    /**
     * @param {object} t — engine trade (with status) ; extra: { signalClose, recovered, orderId }
     */
    upsertTrade(version, t, extra = {}) {
      q.upsertTrade.run({
        date: t.date, version, setup: t.setup, direction: t.direction, status: t.status,
        signal_ts: t.signalTs, signal_close: extra.signalClose ?? null, entry_ts: t.entryTs,
        entry_price: t.entryPrice, stop_level: t.stopLevel, risk_pts: t.riskPts,
        exit_ts: t.exitTs, exit_price: t.exitPrice, exit_reason: t.exitReason,
        gross_pts: t.grossPts ?? null, net_pts: t.netPts ?? null, r: t.r ?? null,
        recovered: extra.recovered ? 1 : 0, order_id: extra.orderId || null,
        data: JSON.stringify(t), updated_at: nowIso(),
      });
    },

    trades(version, from = '0000-00-00', to = '9999-12-31') {
      return q.trades.all(version, from, to).map((r) => ({
        ...JSON.parse(r.data), status: r.status, recovered: !!r.recovered,
        signalClose: r.signal_close, orderId: r.order_id,
      }));
    },

    setStatus(obj) { q.setStatus.run(JSON.stringify(obj), nowIso()); },

    getStatus() {
      const r = q.status.get();
      return r ? { ...JSON.parse(r.data), savedAt: r.updated_at } : null;
    },

    saveReconcile(date, version, data) { q.saveReconcile.run(date, version, JSON.stringify(data), nowIso()); },

    getReconcile(date, version) {
      const r = q.reconcile.get(date, version);
      return r ? { ...JSON.parse(r.data), createdAt: r.created_at } : null;
    },

    listReconciles(version) {
      return q.reconciles.all(version).map((r) => ({ date: r.date, ...JSON.parse(r.data), createdAt: r.created_at }));
    },
  };
}

let defaultStore = null;
/** Store on the main drishti.db, opened on first use. */
function getPaperStore() {
  if (!defaultStore) defaultStore = createPaperStore(require('../data/db').db);
  return defaultStore;
}

module.exports = { createPaperStore, getPaperStore };
