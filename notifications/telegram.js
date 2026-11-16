/**
 * @file telegram.js
 * @description Two-direction Telegram bot. Outbound: trade approvals, alerts, summaries.
 *              Inbound: /status, /pause, /resume, /squareoff, /mode commands.
 *              Only responds to TELEGRAM_CHAT_ID — all other senders silently ignored.
 *              Call start(BotClass?) to initialise; BotClass param allows test injection.
 */
'use strict';

const eventBus = require('../core/event-bus');
const EVENTS   = require('../core/events');
const config   = require('../config');

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [Telegram] [${level}] ${msg}`);
}

function footer() {
  return `\n\n_Mode: ${config.INTELLIGENCE_MODE}_`;
}

class TelegramNotifier {
  constructor() {
    this._bot             = null;
    this._authorizedId    = null;
    this._pendingApproval = null;  // { messageId, timer }
  }

  /**
   * Initialise the bot and register all listeners.
   * @param {Function} [BotClass] — inject mock class for tests
   */
  start(BotClass) {
    const Bot          = BotClass || require('node-telegram-bot-api');
    this._bot          = new Bot(config.TELEGRAM_BOT_TOKEN || 'TEST_TOKEN', { polling: true });
    this._authorizedId  = parseInt(config.TELEGRAM_CHAT_ID, 10);
    this._authorizedIds = new Set(config.TELEGRAM_AUTHORIZED_USER_IDS || [this._authorizedId]);
    this._registerInbound();
    this._registerOutbound();
    this._setCommandMenu();
    log('INFO', 'Telegram bot started');
  }

  _setCommandMenu() {
    this._bot.setMyCommands([
      { command: 'status',     description: 'Current position, P&L, regime' },
      { command: 'mode',       description: 'Switch mode — /mode [AI|RULES|HYBRID]' },
      { command: 'datasource', description: 'Switch data source — /datasource [NSE|DHAN]' },
      { command: 'scan',       description: 'Equity scan — /scan SYMBOL [--claude|--confirm]' },
      { command: 'pause',      description: 'Pause new trade entries' },
      { command: 'resume',     description: 'Resume trade entries' },
      { command: 'squareoff',  description: 'Manually square off all positions' },
      { command: 'smm',        description: 'Swing signals — /smm [SYMBOL|all|why|enter|exit]' },
      { command: 'help',       description: 'Show all available commands' },
    ]).catch(err => log('WARN', `setMyCommands failed: ${err.message}`));
  }

  // ── Inbound ───────────────────────────────────────────────────────────────

  _registerInbound() {
    this._bot.on('message', (msg) => {
      if (!this._authorizedIds.has(msg.from.id)) return;  // silently ignore unauthorized

      const text   = (msg.text || '').trim();
      const chatId = msg.chat.id;

      if (text === '/help' || text === '/start') {
        this._bot.sendMessage(chatId,
          `*Drishti Commands*\n\n` +
          `/status — position, P&L, regime\n` +
          `/mode [AI|RULES|HYBRID] — switch intelligence mode\n` +
          `/datasource [NSE|DHAN] — switch data source\n` +
          `/scan SYMBOL — equity directional scan\n` +
          `/scan SYMBOL --claude — scan with Claude analysis\n` +
          `/scan SYMBOL --confirm — rules + Claude confirmation\n` +
          `/smm — swing signal scan (all universe)\n` +
          `/smm SYMBOL — swing scan for one symbol\n` +
          `/smm all — include NEGATIVE-tier signals\n` +
          `/smm all SYMBOL — include NEGATIVE for one symbol\n` +
          `/smm why SYMBOL [SETUP_ID] — full checklist read-out\n` +
          `/smm enter SYMBOL SETUP_ID [LONG|SHORT] [PRICE] — log entry\n` +
          `/smm exit SYMBOL PRICE — log exit\n` +
          `/smm positions — list open swing trades\n` +
          `/pause — block new trade entries\n` +
          `/resume — unblock entries\n` +
          `/squareoff — manually exit all positions\n` +
          `/help — show this message`,
          { parse_mode: 'Markdown' }
        );
        return;
      }
      if (text === '/pause') {
        eventBus.emit(EVENTS.PAUSE_REQUESTED, {});
        this._bot.sendMessage(chatId, `Trading paused. New entries blocked.${footer()}`);
        return;
      }
      if (text === '/resume') {
        eventBus.emit(EVENTS.RESUME_REQUESTED, {});
        this._bot.sendMessage(chatId, `Trading resumed.${footer()}`);
        return;
      }
      if (text === '/squareoff') {
        eventBus.emit(EVENTS.EXIT_TRIGGERED, { source: 'TELEGRAM_MANUAL' });
        this._bot.sendMessage(chatId, `Manual square-off triggered.${footer()}`);
        return;
      }
      if (text.startsWith('/mode')) {
        const mode = (text.split(' ')[1] || '').toUpperCase();
        if (['AI', 'RULES', 'HYBRID'].includes(mode)) {
          config.INTELLIGENCE_MODE = mode;
          this._bot.sendMessage(chatId, `Switched to ${mode} mode.${footer()}`);
        } else {
          this._bot.sendMessage(chatId, `Current mode: ${config.INTELLIGENCE_MODE}\nUsage: /mode [AI|RULES|HYBRID]${footer()}`);
        }
        return;
      }
      if (text.startsWith('/datasource')) {
        const src = (text.split(' ')[1] || '').toUpperCase();
        if (['NSE', 'DHAN'].includes(src)) {
          config.DATA_SOURCE = src;
          this._bot.sendMessage(chatId, `Data source switched to ${src}. Note: restart required for tick stream to reconnect.${footer()}`);
        } else {
          this._bot.sendMessage(chatId, `Current data source: ${config.DATA_SOURCE}\nUsage: /datasource [NSE|DHAN]${footer()}`);
        }
        return;
      }
      if (text.startsWith('/scan')) {
        const parts  = text.split(/\s+/);
        const symbol = (parts[1] || '').toUpperCase() || null;
        const flag   = (parts[2] || '').toLowerCase(); // '--claude' | '--confirm' | ''

        if (!symbol) {
          this._bot.sendMessage(chatId, `Usage: /scan SYMBOL [--claude|--confirm]\nExamples:\n  /scan BANKNIFTY\n  /scan RELIANCE\n  /scan RELIANCE --claude\n  /scan RELIANCE --confirm${footer()}`);
          return;
        }

        // ── Equity directional scan (Phase 6) — non-index symbols ─────────────
        const INDEX_SYMBOLS = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY']);
        if (!INDEX_SYMBOLS.has(symbol)) {
          const mode = flag === '--claude' ? 'claude' : flag === '--confirm' ? 'confirm' : 'rules';
          this._bot.sendMessage(chatId, `Scanning ${symbol} [equity, mode=${mode}]...${footer()}`);
          const equityScanner = require('../intelligence/equity-scanner');
          equityScanner.scan(symbol, mode)
            .then((result) => {
              if (result.error) {
                this._bot.sendMessage(chatId, `Equity scan failed for ${symbol}: ${result.error}${footer()}`);
                return;
              }
              const c   = result.confluence || {};
              const ctx = result.context   || {};

              const tfLine = c.timeframeScores
                ? `15m: ${c.timeframeScores[15] ?? 0}%  5m: ${c.timeframeScores[5] ?? 0}%  1m: ${c.timeframeScores[1] ?? 0}%`
                : 'N/A';

              const stateEmoji = c.state === 'CONFIRMED' ? '✅' : c.state === 'FORMING' ? '⏳' : '—';

              const lines = [
                `*${symbol} — ${c.dominantPattern ?? 'No Pattern'} [${c.state ?? 'NONE'}]* ${stateEmoji}`,
                `Direction: ${c.dominantDirection ?? 'N/A'}`,
                `Confluence: ${c.score ?? 0}% (${tfLine})`,
                ``,
                `Price vs VWAP: ${ctx.vwap != null ? (result.context ? 'see levels' : 'N/A') : 'N/A'}`,
                `Key Levels: PDH ${ctx.prevDayHigh ?? 'N/A'} | PDL ${ctx.prevDayLow ?? 'N/A'} | Day Open ${ctx.dayOpen ?? 'N/A'}`,
                `VWAP: ${ctx.vwap != null ? ctx.vwap.toFixed(2) : 'N/A'}`,
              ];

              // Top signals per timeframe
              const sigMap = {};
              for (const sr of (result.strategyResults || [])) {
                if (sr.signals && sr.signals.length > 0) {
                  sigMap[sr.timeframe] = sigMap[sr.timeframe] || [];
                  sigMap[sr.timeframe].push(`${sr.strategy}: ${sr.signals[0]}`);
                }
              }
              if (Object.keys(sigMap).length > 0) {
                lines.push(`\nSignals:`);
                for (const tf of [15, 5, 1]) {
                  if (sigMap[tf]) lines.push(`• ${tf}m: ${sigMap[tf].join('; ')}`);
                }
              }

              // Claude reasoning if present
              if (result.claudeReasoning?.reasoning) {
                lines.push(`\nClaude: "${result.claudeReasoning.reasoning}"`);
              }

              lines.push(`\nScan: ${mode.toUpperCase()} | ${new Date().toTimeString().slice(0, 8)}`);

              this._bot.sendMessage(chatId, lines.join('\n') + footer(), { parse_mode: 'Markdown' });
            })
            .catch((err) => {
              this._bot.sendMessage(chatId, `Equity scan error for ${symbol}: ${err.message}${footer()}`);
            });
          return;
        }

        // ── Index deep scan (Phase 5) ─────────────────────────────────────────
        this._bot.sendMessage(chatId, `Scanning ${symbol}...${footer()}`);
        const symbolScanner = require('../intelligence/symbol-scanner');
        symbolScanner.scan(symbol)
          .then((result) => {
            if (result.error) {
              this._bot.sendMessage(chatId, `Scan failed for ${symbol}: ${result.error}${footer()}`);
              return;
            }
            const stratLines = (result.strategyScores || [])
              .map((s) => `  ${s.strategy}: score=${s.score} eligible=${s.eligible}`)
              .join('\n') || '  none';
            const text2 = [
              `*Scan Result: ${symbol}*`,
              `Composite Score: ${result.score}/100`,
              `Underlying: ${result.chain?.underlyingValue ?? 'N/A'}  ATM: ${result.chain?.atmStrike ?? 'N/A'}`,
              `PCR: ${result.chain?.pcr ?? 'N/A'}  VIX: ${result.chain?.vix ?? 'N/A'}`,
              `RSI: ${result.indicators?.rsi?.toFixed(1) ?? 'N/A'}  BB Width: ${result.indicators?.bbWidth?.toFixed(2) ?? 'N/A'}%`,
              `\nStrategy Scores:\n${stratLines}`,
              result.score >= require('../config').DEEP_SCAN_CONFIDENCE_THRESHOLD
                ? `\n⚡ FLAGGED — score above threshold` : '',
            ].filter(Boolean).join('\n');
            this._bot.sendMessage(chatId, text2 + footer(), { parse_mode: 'Markdown' });
          })
          .catch((err) => {
            this._bot.sendMessage(chatId, `Scan error for ${symbol}: ${err.message}${footer()}`);
          });
        return;
      }
      if (text === '/watchlist') {
        const watchlistManager = require('../intelligence/watchlist-manager');
        const ranked = watchlistManager.getRanked();
        if (ranked.length === 0) {
          this._bot.sendMessage(chatId, `Watchlist is empty — no scan results yet.${footer()}`);
          return;
        }
        const lines = ranked.map((e, i) => `${i + 1}. ${e.symbol}: ${e.score}/100`).join('\n');
        this._bot.sendMessage(chatId, `*Watchlist (${ranked.length} symbols)*\n${lines}${footer()}`, { parse_mode: 'Markdown' });
        return;
      }
      if (text.startsWith('/smm')) {
        this._handleSmm(chatId, text);
        return;
      }
      if (text === '/status') {
        const snap = (() => {
          try { return require('../core/session-context').shared.snapshot(); } catch { return {}; }
        })();
        const lines = [
          `*Drishti Status*`,
          `Mode: ${config.INTELLIGENCE_MODE}`,
          `Execution: ${config.EXECUTION_MODE}`,
          `Day P&L: ₹${snap.pnlToday ?? 0}`,
          `Trades today: ${snap.tradesToday ?? 0}`,
          `VIX: ${snap.vixCurrent ?? 'N/A'}`,
        ].join('\n');
        this._bot.sendMessage(chatId, lines + footer(), { parse_mode: 'Markdown' });
        return;
      }
    });

    this._bot.on('callback_query', async (query) => {
      if (query.from.id !== this._authorizedId) return;
      if (!this._pendingApproval) return;

      const { timer } = this._pendingApproval;
      clearTimeout(timer);
      this._pendingApproval = null;

      await this._bot.answerCallbackQuery(query.id);
      await this._bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
        chat_id:    this._authorizedId,
        message_id: query.message.message_id,
      });

      if (query.data === 'APPROVE') {
        eventBus.emit(EVENTS.USER_APPROVED, { source: 'TELEGRAM' });
        log('INFO', 'Trade approved by user');
      } else {
        eventBus.emit(EVENTS.USER_REJECTED, { source: 'TELEGRAM', reason: 'User rejected' });
        log('INFO', 'Trade rejected by user');
      }
    });
  }

  // ── Outbound ──────────────────────────────────────────────────────────────

  _registerOutbound() {
    eventBus.on(EVENTS.SIGNAL_GENERATED,    (payload) => this._onSignal(payload));
    eventBus.on(EVENTS.POSITION_FLAGGED,    (payload) => this._onFlagged(payload));
    eventBus.on(EVENTS.CIRCUIT_BREAKER_HIT, (payload) => this._onCircuitBreaker(payload));
    eventBus.on(EVENTS.OPTIONS_CHAIN_STALE, (payload) => this._onStale(payload));
    eventBus.on(EVENTS.POSITION_CLOSED,     (payload) => this._onClosed(payload));
    eventBus.on(EVENTS.SWING_SCAN_COMPLETED,(payload) => this._onSwingScanCompleted(payload));
  }

  async _onSignal(payload) {
    if (!this._bot) return;
    const { strikes, expectedPremium, optionsSnapshot } = payload;
    const text = [
      `*New Iron Condor Signal*`,
      `Short CE: ${strikes.shortCe} | Long CE: ${strikes.longCe}`,
      `Short PE: ${strikes.shortPe} | Long PE: ${strikes.longPe}`,
      `Expected premium: ₹${expectedPremium ?? 'N/A'}`,
      `VIX: ${optionsSnapshot?.vix} | PCR: ${optionsSnapshot?.pcr}`,
      `\nApprove this trade?`,
    ].join('\n');

    const msg = await this._bot.sendMessage(this._authorizedId, text + footer(), {
      parse_mode:   'Markdown',
      reply_markup: {
        inline_keyboard: [[
          { text: 'YES', callback_data: 'APPROVE' },
          { text: 'NO',  callback_data: 'REJECT'  },
        ]],
      },
    });

    const timer = setTimeout(() => {
      if (!this._pendingApproval) return;
      this._pendingApproval = null;
      eventBus.emit(EVENTS.USER_REJECTED, { source: 'TELEGRAM', reason: 'Timeout' });
      this._bot.sendMessage(this._authorizedId, `Auto-rejected (timeout — no response in 3 minutes).${footer()}`);
      log('WARN', 'Trade approval timed out');
    }, config.TRADE_APPROVAL_TIMEOUT_MS);

    this._pendingApproval = { messageId: msg.message_id, timer };
  }

  _onFlagged(payload) {
    if (!this._bot) return;
    const text = `*High Risk Alert*\nRule ${payload.rule}: ${payload.reason}\nCE delta: ${payload.ceDelta ?? 'N/A'} | PE delta: ${payload.peDelta ?? 'N/A'}`;
    this._bot.sendMessage(this._authorizedId, text + footer(), { parse_mode: 'Markdown' });
  }

  _onCircuitBreaker(payload) {
    if (!this._bot) return;
    const text = `*Circuit Breaker Tripped*\n${payload.breakerName}: ${payload.reason}`;
    this._bot.sendMessage(this._authorizedId, text + footer(), { parse_mode: 'Markdown' });
  }

  _onStale(payload) {
    if (!this._bot) return;
    this._bot.sendMessage(this._authorizedId, `Options chain data stale: ${payload.reason}${footer()}`);
  }

  _onClosed(payload) {
    if (!this._bot) return;
    const text = `*Trade Closed*\nRealised P&L: ₹${payload.realisedPnl}\nDuration: ${payload.duration}s\nReason: ${payload.reason}`;
    this._bot.sendMessage(this._authorizedId, text + footer(), { parse_mode: 'Markdown' });
  }

  // ── /smm command handler ──────────────────────────────────────────────────

  async _handleSmm(chatId, text) {
    const parts = text.split(/\s+/);
    const sub   = (parts[1] || '').toLowerCase();

    // /smm positions
    if (sub === 'positions') {
      const { readOpen } = require('../journal/swing-journal');
      const open = readOpen();
      if (open.length === 0) {
        this._bot.sendMessage(chatId, `No open swing trades.`);
        return;
      }
      const lines = open.map((t, idx) =>
        `${idx + 1}. ${t.symbol} | ${t.setup_id} | ${t.direction}\n` +
        `   Entry: Rs ${t.entry_price} | Stop: Rs ${t.stop_loss} | Shares: ${t.shares}\n` +
        `   Date: ${t.trade_date}`
      );
      this._bot.sendMessage(chatId,
        `Open Swing Trades (${open.length})\n\n${lines.join('\n\n')}`
      );
      return;
    }

    // /smm exit SYMBOL PRICE
    if (sub === 'exit') {
      const symbol    = (parts[2] || '').toUpperCase();
      const exitPrice = parseFloat(parts[3]);
      if (!symbol || isNaN(exitPrice)) {
        this._bot.sendMessage(chatId, `Usage: /smm exit SYMBOL PRICE\nExample: /smm exit RELIANCE 2950`);
        return;
      }
      const { writeExit, readOpen } = require('../journal/swing-journal');
      const open = readOpen().find(t => t.symbol === symbol);
      if (!open) {
        this._bot.sendMessage(chatId, `No open trade found for ${symbol}.`);
        return;
      }
      const exitDate = new Date().toISOString().slice(0, 10);
      writeExit({ symbol, exitPrice, exitReason: 'MANUAL', exitDate, notes: null });
      eventBus.emit(EVENTS.SWING_TRADE_EXITED, { symbol, exitPrice, exitDate });
      this._bot.sendMessage(chatId,
        `Exit logged\n${symbol} | Rs ${exitPrice} | MANUAL\nDate: ${exitDate}`
      );
      return;
    }

    // /smm enter SYMBOL SETUP_ID [LONG|SHORT] [PRICE]
    if (sub === 'enter') {
      const symbol    = (parts[2] || '').toUpperCase();
      const setupId   = (parts[3] || '').toLowerCase();
      const direction = (parts[4] || 'LONG').toUpperCase();
      const fillPrice = parts[5] ? parseFloat(parts[5]) : null;

      if (!symbol || !setupId) {
        this._bot.sendMessage(chatId,
          `Usage: /smm enter SYMBOL SETUP_ID [LONG|SHORT] [PRICE]\nExample: /smm enter RELIANCE smm-checklist LONG 2890.50`
        );
        return;
      }
      this._bot.sendMessage(chatId, `Looking up ${symbol}/${setupId}...`);

      try {
        await this._ensureFreshData(symbol);
        const swingScanner = require('../intelligence/swing-scanner');
        const { signals } = swingScanner.scan([symbol], [setupId], { includeNegative: true });
        // Task 22: no opposite-direction fallback
        const sig = signals.find(s => s.direction === direction);

        if (!sig) {
          this._bot.sendMessage(chatId, `No TRIGGERED ${direction} signal for ${symbol}/${setupId} today. Nothing logged.`);
          return;
        }

        // Task 23: use fill price when provided; recompute size from actual fill
        const entryPrice = (fillPrice !== null && !isNaN(fillPrice)) ? fillPrice : sig.entry;
        const { computeSize } = require('../core/risk');
        const size = computeSize(entryPrice, sig.stopLoss, direction);
        const rr   = sig.stopLoss !== null && sig.target !== null
          ? Math.abs(sig.target - entryPrice) / Math.abs(entryPrice - sig.stopLoss)
          : null;

        const { writeEntry } = require('../journal/swing-journal');
        const tradeDate = new Date().toISOString().slice(0, 10);
        writeEntry({
          symbol:     sig.symbol,
          setupId:    sig.setupId,
          direction:  sig.direction,
          entryPrice,
          stopLoss:   sig.stopLoss,
          target:     sig.target,
          shares:     size.shares,
          tradeDate,
        });
        eventBus.emit(EVENTS.SWING_TRADE_ENTERED, { symbol: sig.symbol, setupId: sig.setupId, direction: sig.direction });

        this._bot.sendMessage(chatId,
          `Entry logged\n` +
          `${sig.symbol} | ${sig.setupName} | ${sig.direction}\n` +
          `Entry: Rs ${entryPrice.toFixed(2)} | Stop: Rs ${sig.stopLoss.toFixed(2)} | Target: Rs ${sig.target.toFixed(2)}\n` +
          `RR: ${rr !== null ? rr.toFixed(1) : 'N/A'}x | Shares: ${size.shares} | Capital: Rs ${size.capitalRequired.toLocaleString('en-IN')}\n` +
          `Date: ${tradeDate}`
        );
      } catch (err) {
        this._bot.sendMessage(chatId, `Entry failed: ${err.message}`);
      }
      return;
    }

    // /smm why SYMBOL [SETUP_ID]
    if (sub === 'why') {
      const symbol  = (parts[2] || '').toUpperCase();
      const setupId = parts[3] ? parts[3].toLowerCase() : null;
      if (!symbol) {
        this._bot.sendMessage(chatId, `Usage: /smm why SYMBOL [SETUP_ID]\nExample: /smm why RELIANCE`);
        return;
      }
      this._bot.sendMessage(chatId, `Loading checklist for ${symbol}...`);
      try {
        await this._ensureFreshData(symbol);
        const swingScanner = require('../intelligence/swing-scanner');
        const info = swingScanner.explain(symbol, setupId ? [setupId] : null);
        if (!info) {
          this._bot.sendMessage(chatId, `No daily data for ${symbol} — check the symbol name.`);
          return;
        }
        this._sendWhyReport(chatId, info);
      } catch (err) {
        this._bot.sendMessage(chatId, `Why check failed: ${err.message}`);
      }
      return;
    }

    // /smm all [SYMBOL] — scan including NEGATIVE-tier signals
    if (sub === 'all') {
      const symbolFilter = parts[2] ? [parts[2].toUpperCase()] : null;
      this._bot.sendMessage(chatId,
        `Scanning${symbolFilter ? ` ${symbolFilter[0]}` : ' universe'} (all tiers)...`
      );
      try {
        if (symbolFilter) await this._ensureFreshData(symbolFilter[0]);
        const swingScanner = require('../intelligence/swing-scanner');
        const { signals, asOf, hiddenCount } = swingScanner.scan(symbolFilter, null, { includeNegative: true });
        this._sendSignalReport(chatId, signals, asOf, 0);
      } catch (err) {
        this._bot.sendMessage(chatId, `Swing scan error: ${err.message}`);
      }
      return;
    }

    // /smm [SYMBOL] — normal scan (hides NEGATIVE by default)
    const symbolFilter = sub && sub !== ''
      ? [sub.toUpperCase()]
      : null;

    this._bot.sendMessage(chatId,
      `Scanning${symbolFilter ? ` ${symbolFilter[0]}` : ' universe'}...`
    );

    try {
      if (symbolFilter) await this._ensureFreshData(symbolFilter[0]);
      const swingScanner = require('../intelligence/swing-scanner');
      const { signals, hiddenCount, asOf } = swingScanner.scan(symbolFilter);
      this._sendSignalReport(chatId, signals, asOf, hiddenCount);
    } catch (err) {
      this._bot.sendMessage(chatId, `Swing scan error: ${err.message}`);
    }
  }

  /**
   * Ensure a single-symbol scan has fresh candles (< 4 days old, >= 30 bars).
   * Silently passes if data is already current.
   */
  async _ensureFreshData(symbol) {
    const { readDailyCandles } = require('../data/db');
    const today   = new Date().toISOString().slice(0, 10);
    const fromDate = (() => { const d = new Date(); d.setFullYear(d.getFullYear() - 5); return d.toISOString().slice(0, 10); })();
    const fourDaysAgo = (() => { const d = new Date(); d.setDate(d.getDate() - 4); return d.toISOString().slice(0, 10); })();

    const candles = readDailyCandles(symbol, fromDate, today);
    if (candles.length >= 30 && candles[candles.length - 1].date >= fourDaysAgo) return;

    log('INFO', `${symbol}: candles stale or missing — syncing`);
    const { sync } = require('../data/daily-candles');
    await sync(symbol).catch(err => log('WARN', `${symbol} sync failed: ${err.message}`));
  }

  _formatSignalCard(sig) {
    const dir    = sig.direction === 'LONG' ? '🟢' : '🔴';
    const tierTag = sig.tier === 'VALIDATED' ? '[VALIDATED]' :
                    sig.tier === 'NEGATIVE'  ? '[NEGATIVE]'  : '[UNPROVEN]';
    const sub    = sig.subtype ? `\nPattern: ${sig.subtype}` : '';
    const is  = sig.stats && sig.stats.IS;
    const oos = sig.stats && sig.stats.OOS;
    const isLine  = is  ? `IS: ${is.trades} trades, ${(is.win_rate * 100).toFixed(0)}% win, ${is.expectancy_r >= 0 ? '+' : ''}${is.expectancy_r.toFixed(2)}R` : 'IS: not run';
    const oosLine = oos ? `OOS: ${oos.trades} trades, ${(oos.win_rate * 100).toFixed(0)}% win, ${oos.expectancy_r >= 0 ? '+' : ''}${oos.expectancy_r.toFixed(2)}R` : 'OOS: not run';

    return (
      `${dir} ${sig.symbol} | ${sig.setupName} | ${sig.direction} | ${tierTag}${sub}\n` +
      `Candle ${sig.asOf} · last close ${sig.entry.toFixed(2)}\n` +
      `Stop ${sig.stopLoss.toFixed(2)} · Target ${sig.target.toFixed(2)} · RR ${sig.riskReward !== null ? sig.riskReward.toFixed(1) : 'N/A'}\n` +
      `Size ${sig.size.shares} shares (capital ${sig.size.capitalRequired.toLocaleString('en-IN')}) at ${config.SWING_RISK_PCT_PER_TRADE}% risk\n` +
      `Backtest ${isLine} · ${oosLine}\n` +
      `Entry is the next open. Recheck RR at your fill price.`
    );
  }

  _sendSignalReport(chatId, signals, asOf, hiddenCount = 0) {
    if (signals.length === 0 && hiddenCount === 0) {
      this._bot.sendMessage(chatId,
        `Swing Signals — ${asOf}\n\nNo TRIGGERED signals found today.`
      );
      return;
    }

    if (signals.length === 0 && hiddenCount > 0) {
      this._bot.sendMessage(chatId,
        `Swing Signals — ${asOf}\n\nNo VALIDATED/UNPROVEN signals found today.\n${hiddenCount} signal(s) hidden: negative backtest. Send /smm all to see them.`
      );
      return;
    }

    const { writeSignal } = require('../journal/swing-journal');
    signals.forEach(s => writeSignal(s));

    const cards = signals.map(s => this._formatSignalCard(s)).join('\n\n---\n\n');
    let msg = `Swing Signals — ${asOf}\n\n${cards}\n\n${signals.length} signal(s) found`;
    if (hiddenCount > 0) {
      msg += `\n${hiddenCount} signal(s) hidden: negative backtest. Send /smm all to see them.`;
    }
    this._bot.sendMessage(chatId, msg);
  }

  _sendWhyReport(chatId, info) {
    const { symbol, asOf, close, hat, results } = info;
    const lines = [];

    lines.push(`${symbol} · candle ${asOf} · close ${close.toFixed(2)}`);
    lines.push(`Tide (weekly): ${hat.tide} · Wave (daily): ${hat.wave} · Hat: ${hat.hat}`);

    for (const r of results) {
      lines.push('');
      const tierTag = r.tier === 'VALIDATED' ? '[VALIDATED]' :
                      r.tier === 'NEGATIVE'  ? '[NEGATIVE]'  : '[UNPROVEN]';
      const rrStr = r.riskReward !== null ? ` · RR ${r.riskReward.toFixed(1)}` : '';
      const slStr = r.stopLoss  !== null ? ` · stop ${r.stopLoss.toFixed(2)}`  : '';
      const tgtStr = r.target   !== null ? ` · target ${r.target.toFixed(2)}`  : '';
      const blocked = r.blockedBy ? ` (blocked: ${r.blockedBy})` : '';
      lines.push(`${r.setupName}`);
      lines.push(`  ${r.direction}  ${r.state}${blocked}${slStr}${tgtStr}${rrStr}  ${tierTag}`);
      for (const row of r.rows) {
        const mark = row.status === 'PASS' ? '✓' : row.status === 'FAIL' ? '✗' :
                     row.status === 'NA'   ? '-' : '?';
        lines.push(`    ${mark} ${row.label}${row.detail ? ': ' + row.detail : ''}`);
      }
    }

    // Send in chunks of <= 3500 characters
    let chunk = '';
    for (const line of lines) {
      if (chunk.length + line.length + 1 > 3500) {
        this._bot.sendMessage(chatId, chunk);
        chunk = line + '\n';
      } else {
        chunk += line + '\n';
      }
    }
    if (chunk.trim()) this._bot.sendMessage(chatId, chunk);
  }

  _onSwingScanCompleted(payload) {
    if (!this._bot) return;
    const { signals, count, hiddenCount } = payload;
    if (!signals || count === 0) return;
    this._sendSignalReport(this._authorizedId, signals,
      new Date().toISOString().slice(0, 10), hiddenCount || 0);
  }

  /**
   * Sends a freeform alert message to the authorised chat.
   * Safe to call before start() — silently skips if bot not yet initialised.
   * @param {string} text - Plain or Markdown text
   */
  sendAlert(text) {
    if (!this._bot) return;
    this._bot.sendMessage(this._authorizedId, text + footer(), { parse_mode: 'Markdown' });
  }
}

module.exports = new TelegramNotifier();
