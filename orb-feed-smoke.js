#!/usr/bin/env node
/**
 * @file orb-feed-smoke.js
 * @description Phase 12 smoke check for the Upstox live feed. Run at/after 09:15 IST:
 *                node orb-feed-smoke.js [--minutes 2] [--symbol NIFTY] [--raw]
 *              Prints live ticks, builds 1-minute candles with the same builder the paper runner
 *              uses, and compares every completed minute with Upstox's own 1m candle (I1, from the
 *              feed) and, at the end, with the same-day REST candles. Read-only; writes nothing.
 *              Exit code 0 when every compared minute matches (±0.05), 1 otherwise.
 */

'use strict';

require('dotenv').config();
const config   = require('./config');
const eventBus = require('./core/event-bus');
const EVENTS   = require('./core/events');
const source   = require('./data/sources/upstox-source');
const { SessionMinuteBuilder, istParts } = require('./data/session-minute-builder');
const { fetchIntradayToday } = require('./data/upstox-history');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [FeedSmoke] [${level}] ${msg}`);
}

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const MINUTES = parseInt(arg('minutes', '2'), 10);
const SYMBOL  = String(arg('symbol', config.ORB_PAPER_SYMBOL)).toUpperCase();
const RAW     = arg('raw', false) === true;
const TOL     = 0.05;
const MAX_MS  = (MINUTES + 2) * 60 * 1000;

const builder = new SessionMinuteBuilder();
const exchangeBars = new Map();       // IST label → latest Upstox I1 bar seen for that minute
const ours = [];                      // completed, non-partial candles
const results = [];                   // { ts, vsFeed, vsRest }
let ticks = 0, firstTickAt = null, i1Explained = false;

const fmt = (c) => `O ${c.open} H ${c.high} L ${c.low} C ${c.close}`;
const timeOf = (ms) => new Date(ms + 330 * 60000).toISOString().slice(11, 23);

function diff(a, b) {
  if (!b) return null;
  return Math.max(...['open', 'high', 'low', 'close'].map((k) => Math.abs(a[k] - b[k])));
}

function compareWithFeed(candle) {
  const ex = exchangeBars.get(candle.ts);
  const d = diff(candle, ex);
  const row = { ts: candle.ts, vsFeed: d, vsRest: null };
  results.push(row);
  if (d === null) log('WARN', `${candle.ts} ours ${fmt(candle)} | no Upstox I1 candle seen for this minute`);
  else log(d <= TOL ? 'INFO' : 'WARN',
    `${candle.ts} ours ${fmt(candle)} (${candle.ticks} ticks) | Upstox I1 ${fmt(ex)} → ${d <= TOL ? 'MATCH' : `DIFF ${d.toFixed(2)}`}`);
}

async function finish(reason) {
  source.stop();
  log('INFO', `Stopping (${reason}). Ticks received: ${ticks}; ignored outside session: ${builder.ignored.outOfSession}`);
  if (ours.length) {
    try {
      const rest = new Map((await fetchIntradayToday(SYMBOL)).map((c) => [c.ts, c]));
      for (const r of results) {
        const c = ours.find((x) => x.ts === r.ts);
        r.vsRest = diff(c, rest.get(r.ts));
        log('INFO', `${r.ts} vs REST intraday candle: ${r.vsRest === null ? 'not available yet' : r.vsRest <= TOL ? 'MATCH' : `DIFF ${r.vsRest.toFixed(2)}`}`);
      }
    } catch (err) {
      log('WARN', `REST intraday fetch failed: ${err.message}`);
    }
  }
  const compared = results.filter((r) => r.vsFeed !== null);
  const bad = results.filter((r) => (r.vsFeed !== null && r.vsFeed > TOL) || (r.vsRest !== null && r.vsRest > TOL));
  if (firstTickAt === null) log('WARN', 'No ticks inside 09:15–15:29 IST — market closed or feed idle.');
  else log('INFO', `Tick rate: ${(ticks / ((Date.now() - firstTickAt) / 1000)).toFixed(2)}/s`);
  log(bad.length || !compared.length ? 'WARN' : 'INFO',
    `Minutes compared: ${compared.length}; mismatches: ${bad.length}`);
  process.exit(bad.length || !compared.length ? 1 : 0);
}

eventBus.on(EVENTS.MARKET_STATUS, ({ segments }) => log('INFO', `Market status NSE_INDEX: ${segments.NSE_INDEX}`));
eventBus.on(EVENTS.WEBSOCKET_DISCONNECTED, ({ code }) => log('WARN', `Disconnected (code ${code})`));

eventBus.on(EVENTS.TICK_RECEIVED, (t) => {
  if (t.symbol !== SYMBOL) return;
  if (t.exchangeBar) {
    const label = istParts(t.exchangeBar.ts).label;
    exchangeBars.set(label, t.exchangeBar);
    if (!i1Explained) {
      i1Explained = true;
      log('INFO', `Upstox I1 candle on first tick is labelled ${label} (tick time ${timeOf(t.timestamp)})`);
    }
  }
  const r = builder.onTick(t.timestamp, t.ltp);
  if (RAW || !r.ignored) console.log(`  ${timeOf(t.timestamp)}  ltp ${t.ltp}${r.ignored ? `  (ignored: ${r.ignored})` : ''}`);
  if (r.ignored) return;
  ticks++;
  if (firstTickAt === null) firstTickAt = Date.now();
  if (r.closed) {
    if (r.closed.partial) log('INFO', `${r.closed.ts} closed — partial (started mid-minute), not compared`);
    else {
      ours.push(r.closed);
      const c = r.closed;
      setTimeout(() => compareWithFeed(c), 3000);
    }
  }
  if (r.opened) {
    log('INFO', `${r.opened.ts} opened at ${r.opened.open}${r.opened.partial ? ' (partial)' : ''}${r.opened.gapBefore ? ` — ${r.opened.gapBefore} minute(s) had no ticks` : ''}`);
    if (ours.length >= MINUTES) setTimeout(() => finish(`${MINUTES} minute(s) compared`), 3500);
  }
});

log('INFO', `Upstox feed smoke check: ${SYMBOL}, ${MINUTES} complete minute(s), max ${MAX_MS / 60000} min`);
if (!config.UPSTOX_ANALYTICS_TOKEN) { log('ERROR', 'UPSTOX_ANALYTICS_TOKEN is not set in .env'); process.exit(1); }
source.subscribeSymbol(SYMBOL);
source.start();
setTimeout(() => finish('time limit'), MAX_MS);
process.on('SIGINT', () => finish('interrupted'));
