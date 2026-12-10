#!/usr/bin/env node
/**
 * @file orb-paper.js
 * @description Phase 12 CLI: live ORB paper trading on the Upstox feed (no real orders).
 *
 *   node orb-paper.js                    stay running; on trading days connect 09:05, trade the
 *                                        09:15:00–15:29:59 ticks, settle at 15:30, disconnect 15:35,
 *                                        reconcile with Upstox's official candles from 15:40
 *   node orb-paper.js --now              connect immediately, whatever the time (testing)
 *   node orb-paper.js --reconcile [DATE] re-run the end-of-day check (default today; a past DATE
 *                                        uses official candles already in intraday_candles)
 *   node orb-paper.js --replay DATE      replay a stored day through the live path (synthetic ticks,
 *                                        in-memory DB, no network) and compare with the backtest
 *
 *   Paper state lives in drishti.db (journal/orb-paper-store.js); the /orb UI "Live paper" tab reads it.
 *   Exits follow config.ORB_FORWARD_EXITS (version config.ORB_FORWARD_VERSION).
 */

'use strict';

require('dotenv').config();
const config   = require('./config');
const eventBus = require('./core/event-bus');
const EVENTS   = require('./core/events');
const holidays = require('./holidays.json');
const { getPaperStore, createPaperStore } = require('./journal/orb-paper-store');
const { getStore } = require('./data/intraday-candles');
const { fetchIntradayToday } = require('./data/upstox-history');
const { istParts, labelToMs } = require('./data/session-minute-builder');
const { exitRuleFromConfig } = require('./backtest/orb-exit-rules');
const { OrbPaperRunner, syntheticTicks } = require('./strategies/orb/orb-paper-runner');
const OrbPaperExecutor = require('./execution/orb-paper-executor');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [OrbPaperCLI] [${level}] ${msg}`);
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const SYMBOL    = config.ORB_PAPER_SYMBOL;
const VERSION   = config.ORB_FORWARD_VERSION;
const exitRule  = exitRuleFromConfig(config.ORB_FORWARD_EXITS);
const HOLIDAYS  = new Set(Object.values(holidays).filter(Array.isArray).flat().map((h) => h.date));
const SETTLE_AT = '15:30:05';
const RECONCILE_RETRY_MS = 5 * 60 * 1000;
const RECONCILE_GIVE_UP  = '17:00';

const istNow = () => {
  const iso = new Date(Date.now() + 330 * 60000).toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), hhmmss: iso.slice(11, 19) };
};

function isTradingDay(date) {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  return dow >= 1 && dow <= 5 && !HOLIDAYS.has(date);
}

function makeRunner(store, overrides = {}) {
  return new OrbPaperRunner({
    store, bus: eventBus, executor: new OrbPaperExecutor(),
    fetchIntraday: fetchIntradayToday,
    saveOfficial: (rows) => getStore().upsertMany(rows),
    symbol: SYMBOL, version: VERSION, costPoints: config.ORB_PAPER_COST_POINTS, exitRule,
    ...overrides,
  });
}

/** Refuses to start when another runner wrote a heartbeat in the last 10 s and is still alive. */
function assertSingleInstance(store) {
  const s = store.getStatus();
  if (!s || !s.pid || s.pid === process.pid || s.phase === 'STOPPED') return;
  const fresh = Date.now() - Date.parse(s.savedAt) < 10000;
  let alive = false;
  try { process.kill(s.pid, 0); alive = true; } catch (_) { /* not running */ }
  if (fresh && alive) {
    log('ERROR', `Another orb-paper runner is already running (pid ${s.pid}). Stop it first.`);
    process.exit(1);
  }
}

// ── --replay DATE ──────────────────────────────────────────────────────────

async function replay(date) {
  const { simulateDay } = require('./backtest/orb-backtester');
  const candles = getStore().getRange(SYMBOL, date, date);
  if (!candles.length) { log('ERROR', `No stored ${SYMBOL} candles for ${date}`); process.exit(1); }
  const Database = require('better-sqlite3');
  const store = createPaperStore(new Database(':memory:'));
  let clock = labelToMs(`${date} 09:00`);
  const runner = makeRunner(store, {
    bus: { emit() {} }, fetchIntraday: async () => candles, saveOfficial: () => {}, now: () => clock,
  });
  await runner.startDay(date);
  for (const c of candles) {
    for (const [ms, price] of syntheticTicks(c, labelToMs)) {
      clock = ms;
      runner.onTick({ symbol: SYMBOL, ltp: price, timestamp: ms });
    }
  }
  clock = labelToMs(`${date} 15:30`) + 5000;
  await runner.idle();
  await runner.finishDay();
  const paper = Object.fromEntries(store.trades(VERSION).map((t) => [t.setup, t]));
  let same = 0;
  for (const id of ['A', 'B', 'C']) {
    const { day, trade } = simulateDay(date, candles, id, { costPoints: config.ORB_PAPER_COST_POINTS, exitRule });
    const p = paper[id];
    const fmt = (t) => (t ? `${t.direction} ${t.entryTs.slice(11)} @ ${t.entryPrice} → ${t.exitReason} ${t.exitTs.slice(11)} @ ${t.exitPrice} net ${t.netPts}` : `no trade (${day.state}${day.reason ? ` ${day.reason}` : ''})`);
    const match = (!p && !trade) || (p && trade && ['entryTs', 'entryPrice', 'exitTs', 'exitPrice', 'exitReason'].every((k) => p[k] === trade[k]));
    if (match) same++;
    log(match ? 'INFO' : 'WARN', `${id}: paper ${fmt(p)} | backtest ${fmt(trade)} ${match ? '✓' : '✗'}`);
  }
  log(same === 3 ? 'INFO' : 'WARN', `${date}: ${same}/3 setups identical to the backtest`);
  process.exit(same === 3 ? 0 : 1);
}

// ── --reconcile [DATE] ─────────────────────────────────────────────────────

async function reconcileOnce(date) {
  const store = getPaperStore();
  if (!store.liveCandles(SYMBOL, date).length) { log('ERROR', `No live candles recorded for ${date}`); process.exit(1); }
  const today = istNow().date;
  const runner = makeRunner(store, date === today ? {} : {
    fetchIntraday: async () => getStore().getRange(SYMBOL, date, date),
    saveOfficial: () => {},
  });
  await runner.startDay(date);
  const result = await runner.reconcile();
  process.exit(result ? (result.ok ? 0 : 2) : 1);
}

// ── Live scheduler ─────────────────────────────────────────────────────────

async function live({ now: connectNow }) {
  const store = getPaperStore();
  assertSingleInstance(store);
  if (!config.UPSTOX_ANALYTICS_TOKEN) { log('ERROR', 'UPSTOX_ANALYTICS_TOKEN is not set in .env'); process.exit(1); }
  const source = require('./data/sources/upstox-source');
  require('./notifications/telegram-notify').attach();
  source.subscribeSymbol(SYMBOL);

  const runner = makeRunner(store);
  const st = { phase: 'WAITING', date: null, connected: false, settled: false, reconciled: false, nextReconcileAt: 0, busy: false };

  eventBus.on(EVENTS.TICK_RECEIVED, (t) => runner.onTick(t));
  eventBus.on(EVENTS.WEBSOCKET_CONNECTED, () => runner.setConnected(true));
  eventBus.on(EVENTS.WEBSOCKET_RECONNECTED, () => { log('WARN', 'Feed reconnected — the bar in progress will be backfilled'); runner.onReconnect(); });
  eventBus.on(EVENTS.WEBSOCKET_DISCONNECTED, () => runner.setConnected(false));
  eventBus.on(EVENTS.MARKET_STATUS, ({ segments }) => runner.setMarketStatus(segments));

  const writeStatus = () => {
    const s = runner.date ? runner.status(st.phase) : { version: VERSION, symbol: SYMBOL, phase: st.phase, pid: process.pid, updatedAt: new Date().toISOString(), setups: [] };
    store.setStatus({ ...s, reconciled: st.reconciled, holidaysKnownFor: Object.keys(holidays).filter((k) => /^\d{4}$/.test(k)) });
  };

  const newDay = async (date) => {
    Object.assign(st, { date, settled: false, reconciled: !!store.getReconcile(date, VERSION), nextReconcileAt: 0 });
    await runner.startDay(date);
    log('INFO', `${date}: ready (${VERSION}; A giveback after +${config.ORB_FORWARD_EXITS.A.activatePct}% of entry; B, C baseline)`);
  };

  const tick = async () => {
    if (st.busy) return;
    st.busy = true;
    try {
      const { date, hhmm, hhmmss } = istNow();
      const trading = isTradingDay(date) || connectNow;
      if (!trading) {
        if (st.connected) { source.stop(); st.connected = false; }
        st.phase = 'NOT_A_TRADING_DAY';
        return;
      }
      if (st.date !== date) await newDay(date);

      const inWindow = connectNow ? hhmm < config.ORB_PAPER_DISCONNECT_AT || !runner.dayClosed
        : hhmm >= config.ORB_PAPER_CONNECT_AT && hhmm < config.ORB_PAPER_DISCONNECT_AT;
      if (inWindow && !st.connected) {
        log('INFO', `Connecting to the Upstox feed (${SYMBOL})`);
        source.start();
        st.connected = true;
      }
      if (hhmmss >= SETTLE_AT && !st.settled && (st.connected || store.liveCandles(SYMBOL, date).length)) {
        st.settled = true;
        await runner.finishDay();
      }
      if (hhmm >= config.ORB_PAPER_DISCONNECT_AT && st.connected) {
        source.stop();
        st.connected = false;
        runner.setConnected(false);
      }
      if (st.settled && !st.reconciled && hhmm >= config.ORB_PAPER_RECONCILE_AT && hhmm < RECONCILE_GIVE_UP
          && Date.now() >= st.nextReconcileAt) {
        st.nextReconcileAt = Date.now() + RECONCILE_RETRY_MS;
        try {
          if (await runner.reconcile()) st.reconciled = true;
        } catch (err) {
          log('ERROR', `Reconcile failed: ${err.message} — retrying in 5 min`);
        }
      }
      st.phase = st.reconciled ? 'RECONCILED'
        : st.settled ? 'SESSION_OVER'
        : st.connected ? 'LIVE'
        : hhmm < config.ORB_PAPER_CONNECT_AT ? 'WAITING' : 'IDLE';
      runner.checkClock();
    } catch (err) {
      log('ERROR', `Scheduler: ${err.stack || err.message}`);
    } finally {
      st.busy = false;
    }
  };

  const shutdown = async (signal) => {
    log('INFO', `${signal} — stopping`);
    source.stop();
    runner.setConnected(false);
    await runner.idle();
    st.phase = 'STOPPED';
    writeStatus();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  if (!Object.keys(holidays).includes(istNow().date.slice(0, 4))) {
    log('WARN', `holidays.json has no ${istNow().date.slice(0, 4)} dates — on an exchange holiday the runner connects and simply sees no session ticks`);
  }
  log('INFO', `ORB paper runner started (pid ${process.pid}); window ${config.ORB_PAPER_CONNECT_AT}–${config.ORB_PAPER_DISCONNECT_AT} IST${connectNow ? ', --now' : ''}`);
  await tick();
  writeStatus();
  setInterval(tick, 1000);
  setInterval(writeStatus, 2000);
}

// ── main ───────────────────────────────────────────────────────────────────

(async () => {
  try {
    if (arg('replay')) return await replay(arg('replay'));
    if (arg('reconcile')) return await reconcileOnce(arg('reconcile') === true ? istNow().date : arg('reconcile'));
    return await live({ now: !!arg('now') });
  } catch (err) {
    log('ERROR', err.stack || err.message);
    process.exit(1);
  }
})();
