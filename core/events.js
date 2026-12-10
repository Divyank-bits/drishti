/**
 * @file events.js
 * @description All event name constants used on the Drishti event bus.
 *              Import these everywhere. Never use raw event name strings in the codebase.
 *              Adding a new event = add it here first, then use the constant.
 */

module.exports = Object.freeze({

  // ── Data Layer ──────────────────────────────────────────────────────────
  TICK_RECEIVED:            'TICK_RECEIVED',
  CANDLE_CLOSE_1M:          'CANDLE_CLOSE_1M',
  CANDLE_CLOSE_5M:          'CANDLE_CLOSE_5M',
  CANDLE_CLOSE_15M:         'CANDLE_CLOSE_15M',
  INDICATORS_UPDATED:       'INDICATORS_UPDATED',
  OPTIONS_CHAIN_UPDATED:    'OPTIONS_CHAIN_UPDATED',
  OPTIONS_CHAIN_STALE:      'OPTIONS_CHAIN_STALE',
  HISTORICAL_DATA_LOADED:   'HISTORICAL_DATA_LOADED',
  STARTUP_DATA_FAILED:      'STARTUP_DATA_FAILED',

  // ── WebSocket ────────────────────────────────────────────────────────────
  WEBSOCKET_CONNECTED:        'WEBSOCKET_CONNECTED',
  WEBSOCKET_DISCONNECTED:     'WEBSOCKET_DISCONNECTED',
  WEBSOCKET_RECONNECTED:      'WEBSOCKET_RECONNECTED',
  WEBSOCKET_RECONNECT_FAILED: 'WEBSOCKET_RECONNECT_FAILED',

  // ── Intelligence / Signal ────────────────────────────────────────────────
  SIGNAL_GENERATED:  'SIGNAL_GENERATED',
  SIGNAL_DISCARDED:  'SIGNAL_DISCARDED',
  CLAUDE_RESPONSE:   'CLAUDE_RESPONSE',
  CLAUDE_API_ERROR:  'CLAUDE_API_ERROR',

  // ── Multi-Strategy (Phase 4) ──────────────────────────────────────────────
  STRATEGY_SELECTED:           'STRATEGY_SELECTED',            // allocator picked a strategy to execute
  STRATEGY_SKIPPED:            'STRATEGY_SKIPPED',             // strategy passed rules but was not selected
  STRATEGY_ALLOCATION_CHANGED: 'STRATEGY_ALLOCATION_CHANGED',  // capital or mode allocation updated at runtime

  // ── Telegram / User Commands ─────────────────────────────────────────────
  USER_APPROVED:              'USER_APPROVED',
  USER_REJECTED:              'USER_REJECTED',
  MANUAL_SQUAREOFF_REQUESTED: 'MANUAL_SQUAREOFF_REQUESTED',
  MODE_CHANGE_REQUESTED:      'MODE_CHANGE_REQUESTED',
  PAUSE_REQUESTED:            'PAUSE_REQUESTED',
  RESUME_REQUESTED:           'RESUME_REQUESTED',

  // ── Order Execution ──────────────────────────────────────────────────────
  ORDER_PLACING:         'ORDER_PLACING',
  ORDER_FILLED:          'ORDER_FILLED',
  ORDER_FAILED:          'ORDER_FAILED',
  ORDER_CANCELLED:       'ORDER_CANCELLED',
  ORDER_EXITED:          'ORDER_EXITED',
  PARTIAL_FILL_ROLLBACK: 'PARTIAL_FILL_ROLLBACK',

  // ── Position Lifecycle ───────────────────────────────────────────────────
  POSITION_ACTIVE:       'POSITION_ACTIVE',
  POSITION_FLAGGED:      'POSITION_FLAGGED',
  POSITION_UPDATED:      'POSITION_UPDATED',
  POSITION_CLOSED:       'POSITION_CLOSED',
  HUNT_SUSPECTED:        'HUNT_SUSPECTED',
  HUNT_DETECTION_RESULT: 'HUNT_DETECTION_RESULT',
  EXIT_TRIGGERED:        'EXIT_TRIGGERED',
  FORCE_EXIT:            'FORCE_EXIT',

  // ── State Machine ────────────────────────────────────────────────────────
  STATE_TRANSITION: 'STATE_TRANSITION',

  // ── Circuit Breakers ─────────────────────────────────────────────────────
  CIRCUIT_BREAKER_HIT:   'CIRCUIT_BREAKER_HIT',
  CIRCUIT_BREAKER_RESET: 'CIRCUIT_BREAKER_RESET',

  // ── Phase 5 — Deep Scan / Watchlist ─────────────────────────────────────
  SCAN_STARTED:        'SCAN_STARTED',         // scan-scheduler begins a scan cycle
  SCAN_RESULT:         'SCAN_RESULT',           // symbol-scanner finished scoring a symbol
  SCAN_SYMBOL_FLAGGED: 'SCAN_SYMBOL_FLAGGED',  // symbol crossed DEEP_SCAN_CONFIDENCE_THRESHOLD
  WATCHLIST_UPDATED:   'WATCHLIST_UPDATED',     // watchlist-manager re-ranked the symbol list

  // ── Phase 6 — Equity Directional Scan ───────────────────────────────────
  EQUITY_SCAN_STARTED:      'EQUITY_SCAN_STARTED',      // equity-scanner begins a scan
  EQUITY_SCAN_RESULT:       'EQUITY_SCAN_RESULT',        // equity-scanner finished (all strategies scored)
  EQUITY_PATTERN_FORMING:   'EQUITY_PATTERN_FORMING',    // confluence ≥ FORMING threshold
  EQUITY_PATTERN_CONFIRMED: 'EQUITY_PATTERN_CONFIRMED',  // confluence ≥ CONFIRMED threshold

  // ── Phase 7 — Swing Backtest ─────────────────────────────────────────────
  SWING_BACKTEST_STARTED:   'SWING_BACKTEST_STARTED',
  SWING_BACKTEST_COMPLETED: 'SWING_BACKTEST_COMPLETED',

  // ── Phase 8 — Swing Scanner ───────────────────────────────────────────────
  SWING_SCAN_STARTED:     'SWING_SCAN_STARTED',
  SWING_SCAN_COMPLETED:   'SWING_SCAN_COMPLETED',
  SWING_SIGNAL_TRIGGERED: 'SWING_SIGNAL_TRIGGERED',
  SWING_TRADE_ENTERED:    'SWING_TRADE_ENTERED',
  SWING_TRADE_EXITED:     'SWING_TRADE_EXITED',

  // ── Phase 12 — Live feed + ORB paper trading ─────────────────────────────
  MARKET_STATUS:       'MARKET_STATUS',        // feed reported exchange segment status
  FEED_STALE:          'FEED_STALE',           // no in-session tick for FEED_STALE_SECONDS
  FEED_RESUMED:        'FEED_RESUMED',         // ticks flowing again after FEED_STALE
  ORB_SETUP_STATE:     'ORB_SETUP_STATE',      // setup machine changed state
  ORB_SIGNAL:          'ORB_SIGNAL',           // setup signalled on a candle close
  ORB_ENTRY_FILLED:    'ORB_ENTRY_FILLED',     // paper entry at the next bar's open
  ORB_ENTRY_SKIPPED:   'ORB_ENTRY_SKIPPED',    // signal not filled (no fill bar / beyond stop)
  ORB_EXIT_PENDING:    'ORB_EXIT_PENDING',     // exit triggered on a close, fills next open
  ORB_EXIT_FILLED:     'ORB_EXIT_FILLED',      // paper exit filled
  ORB_BREAKER_WARNING: 'ORB_BREAKER_WARNING',  // circuit-breaker condition met (log-only in paper)
  ORB_RECONCILED:      'ORB_RECONCILED',       // end-of-day paper vs backtest comparison done

  // ── System ───────────────────────────────────────────────────────────────
  SYSTEM_READY:        'SYSTEM_READY',
  DAILY_SUMMARY:       'DAILY_SUMMARY',
  PRE_MARKET_CHECK:    'PRE_MARKET_CHECK',
  SQUARE_OFF_TRIGGERED:'SQUARE_OFF_TRIGGERED',
});
