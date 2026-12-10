/**
 * @file telegram-notify.js
 * @description Phase 12: send-only Telegram alerts for the ORB paper runner. No polling, so it
 *              never competes with the main bot in index.js for updates. Subscribes to ORB_* and
 *              FEED_* events on the bus. Without TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID it only logs.
 */

'use strict';

const axios    = require('axios');
const config   = require('../config');
const eventBus = require('../core/event-bus');
const EVENTS   = require('../core/events');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [TelegramNotify] [${level}] ${msg}`);
}

const pts = (x) => (x > 0 ? `+${x}` : `${x}`);
const hhmm = (ts) => (ts ? ts.slice(11, 16) : '—');

/** Message text for a bus event, or null to stay quiet. Exported for tests. */
function format(event, p) {
  const tag = `ORB paper · ${p.version || ''}`.trim();
  switch (event) {
    case EVENTS.ORB_ENTRY_FILLED:
      return `🟢 ${tag}\nSetup ${p.setup} ${p.trade.direction} @ ${p.trade.entryPrice} (${hhmm(p.trade.entryTs)})\n` +
        `Stop ${p.trade.stopLevel} on a 1m close · risk ${p.trade.riskPts} pts${p.recovered ? '\n(recovered after a feed gap)' : ''}`;
    case EVENTS.ORB_ENTRY_SKIPPED:
      return `⚪ ${tag}\nSetup ${p.setup} signal not filled: ${p.reason}`;
    case EVENTS.ORB_EXIT_FILLED:
      return `${p.trade.netPts >= 0 ? '✅' : '🔴'} ${tag}\nSetup ${p.setup} ${p.trade.direction} exit ${p.trade.exitReason} @ ${p.trade.exitPrice} (${hhmm(p.trade.exitTs)})\n` +
        `Net ${pts(p.trade.netPts)} pts · ${pts(p.trade.r)}R${p.recovered ? '\n(recovered after a feed gap)' : ''}`;
    case EVENTS.ORB_BREAKER_WARNING:
      return `⚠️ ${tag}\nBreaker condition (log-only, paper keeps running): ${p.message}`;
    case EVENTS.FEED_STALE:
      return `⚠️ ${tag}\nNo NIFTY ticks for ${p.seconds}s — new entries wait until the gap is backfilled.`;
    case EVENTS.ORB_RECONCILED:
      return `📋 ${tag} ${p.date}\n${p.summary}`;
    default:
      return null;
  }
}

class TelegramNotify {
  constructor() {
    this.enabled = !!(config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID);
    this._attached = false;
  }

  attach() {
    if (this._attached) return;
    this._attached = true;
    if (!this.enabled) log('INFO', 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — alerts are logged only');
    for (const ev of [EVENTS.ORB_ENTRY_FILLED, EVENTS.ORB_ENTRY_SKIPPED, EVENTS.ORB_EXIT_FILLED,
      EVENTS.ORB_BREAKER_WARNING, EVENTS.FEED_STALE, EVENTS.ORB_RECONCILED]) {
      eventBus.on(ev, (payload) => this.send(format(ev, payload)));
    }
  }

  async send(text) {
    if (!text) return;
    if (!this.enabled) { log('INFO', `(not sent) ${text.replace(/\n/g, ' | ')}`); return; }
    try {
      await axios.post(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`,
        { chat_id: config.TELEGRAM_CHAT_ID, text }, { timeout: 10000 });
    } catch (err) {
      const status = err.response && err.response.status;
      log('ERROR', `Telegram send failed${status ? ` (HTTP ${status})` : ''}: ${err.message.replace(config.TELEGRAM_BOT_TOKEN, '***')}`);
    }
  }
}

module.exports = new TelegramNotify();
module.exports.format = format;
