# PHASE_8_COMPLETE.md — Evening Scanner, /smm Commands, Risk Module, Swing Journal

## What Was Built

Phase 8 adds the operational layer on top of Phase 7's offline swing engine: a cron-driven evening
scanner, a family of Telegram `/smm` commands, a position-sizing risk module, and a persistent
swing trade journal.

### Components

| Component | Description |
|-----------|-------------|
| **Evening scanner** | Cron job fires at `SWING_SCAN_TIME` (default 15:45 IST). Loads the full swing universe, runs all setups, and broadcasts signal cards via Telegram. |
| **Risk module** | `computeSize(entry, stop, direction)` sizes positions at `SWING_RISK_PCT_PER_TRADE` of `SWING_ACCOUNT_SIZE`. Returns `{ shares, capitalRequired, riskRupees, oneR }`. |
| **Swing journal** | `journal/swing-journal.js` — append-only SQLite writes via `writeSignal`, `writeEntry`, `writeExit`. Readable with `readOpen`, `readAll`. |
| **Telegram commands** | `/smm`, `/smm SYMBOL`, `/smm all`, `/smm all SYMBOL`, `/smm why SYMBOL`, `/smm enter`, `/smm close` |

---

## Phase 8.1 Fixes

Bugs found in review of Phase 7/8 commit `f4bdaa7` and corrected before this phase was confirmed:

### A — RR explosion fixed (base.swing-setup.js)

`_result()` called `riskReward(null, stop, target)`. With a null entry the helper used `stop ± 1e-9`
as the pivot, so risk ≈ 0 and RR exploded to ~25 billion. The scanner sorted by RR and printed it.

**Fix:** `evaluate()` is now a template method in the base class. It calls the subclass's
`_evaluate(ctx)`, then stamps:
- `result.asOf = daily[i].date`
- `result.riskReward = riskReward(daily[i].close, stopLoss, target, direction)` — or `null`

`riskReward(null, …)` now returns `null` instead of using the 1e-9 trick. All six setup files
renamed `evaluate` → `_evaluate`.

### B — asOf always null fixed

`_result()` set `asOf: null`; callers were supposed to fill it but didn't. Template method now
fills it reliably using `daily[i].date`.

### C — Backtest evidence attached to signals (swing-scanner.js, core/risk.js, data/db.js)

Scanner now reads `setup_stats` for each signal and attaches `stats` (IS/OOS rows) and `tier`:

- **VALIDATED** — both IS and OOS rows exist, neither is `low_sample`, both have `expectancy_r > 0`
- **NEGATIVE** — IS or OOS row exists, is not `low_sample`, and has `expectancy_r ≤ 0`
- **UNPROVEN** — no rows, `low_sample`, or OOS not yet run

Signals are sorted VALIDATED → UNPROVEN → NEGATIVE, then by RR descending. NEGATIVE signals
are hidden by default (`SWING_ALERT_HIDE_NEGATIVE=true`); `/smm all` shows them.

### D — Sandwich PAPA #7 tightened (sandwich.swing-setup.js)

The alternating run now **must end at bar `i − 1`** (the candle immediately before the breakout
candle). Previously the run only had to start within the last 10 bars and could end several bars
before the trigger, which did not match the course rule.

### E — /smm why SYMBOL added (notifications/telegram.js, swing-scanner.js)

`explain(symbol, setupIds)` runs all 6 setups × 2 directions on the latest bar of a symbol and
returns every result with its checklist rows — no event emission, no journal write. The Telegram
handler formats the results as a plain-text checklist. For non-matching results the SMM Checklist
now returns its `tide` and `wave` rows so the user can see exactly why the hat did not match.

### F — /smm enter fallback and price fixes (notifications/telegram.js)

- Removed the opposite-direction fallback (no LONG → try SHORT). Now replies that the direction
  is not signalled and logs nothing.
- Added optional `PRICE` argument: `/smm enter SYMBOL SETUP_ID LONG|SHORT [PRICE]`. When given,
  uses `PRICE` as entry and recomputes shares and RR from it.

---

## Files Changed / Created

### New files
| File | Purpose |
|------|---------|
| `core/risk.js` | `computeSize`, `tierFor` |
| `journal/swing-journal.js` | Append-only swing trade journal |
| `PHASE_8_COMPLETE.md` | This file |

### Modified files
| File | Change |
|------|--------|
| `config.js` | Added `SWING_SCAN_ENABLED`, `SWING_SCAN_TIME`, `SWING_ACCOUNT_SIZE`, `SWING_RISK_PCT_PER_TRADE`, `SWING_ALERT_HIDE_NEGATIVE` |
| `core/events.js` | Added `SWING_SCAN_STARTED`, `SWING_SCAN_COMPLETED`, `SWING_SIGNAL_TRIGGERED`, `SWING_TRADE_ENTERED`, `SWING_TRADE_EXITED` |
| `data/db.js` | Added `swing_trades` table, `readSetupStats` prepared statement |
| `intelligence/swing-scanner.js` | Full rewrite: `scan()` with tier/stats, `explain()` for /smm why |
| `notifications/telegram.js` | `/smm` family of commands, `/smm all`, `/smm why`, `/smm enter` fixes |
| `strategies/swing/base.swing-setup.js` | Template method `evaluate`, `hatDetail`, RR fix, asOf fix |
| `strategies/swing/registry.js` | Validates `_evaluate` instead of `evaluate` |
| All 6 `*.swing-setup.js` | Renamed `evaluate` → `_evaluate` |
| `tests/test-phase8.js` | 64 tests for all new components |
| `tests/test-phase7-setups.js` | +9 tests (RR/asOf gates, Sandwich PAPA#7 gate) |

---

## How to Run

```bash
# Run the system (scanner fires at 15:45 IST via cron)
npm start

# Manual scan via Telegram
/smm                    # scan full universe, hide NEGATIVE
/smm RELIANCE           # scan one symbol
/smm all                # scan full universe, show NEGATIVE
/smm why RELIANCE       # full checklist for RELIANCE
/smm enter RELIANCE sandwich LONG          # journal entry at last close
/smm enter RELIANCE sandwich LONG 1420.50  # journal entry at fill price
/smm close RELIANCE                        # close open trade
```

---

## Test Results

```
npm run test:phase8
  Phase 8 tests: 64 passed, 0 failed

node tests/test-phase7-setups.js
  Setup tests: 136 passed, 0 failed   (+9 from Phase 8.1 gates)

npm run test:phase7
  Backtester tests:  18 passed, 0 failed
  Lookahead tests:   78 passed, 0 failed
```

---

## Out-of-Sample Status

No `setup_stats` OOS rows exist. The Sandwich logic change (Phase 8.1 Block 2) altered which bars
trigger. Because the backtest has not yet been run with the new logic, the held-out OOS data is
still clean. Run OOS once, after daily candle data is loaded, as the first check of the corrected
Sandwich rule.

---

## Known Limitations

- **Backtest numbers not updated:** No daily candle data is loaded on this machine. The
  `setup_stats` table is empty. Run `npm run swing:sync` then `npm run swing:backtest` to populate
  it, and separately `node swing-backtest.js --sample OOS` for the held-out check.
- **On-demand sync unimplemented in production:** The `_ensureFreshData` path in `telegram.js`
  calls `sync()` which is network-dependent; in a CI/test environment it will warn and proceed.
- **/smm why Gate 6 not tested in CI:** Requires a live Telegram connection and synced data.
- **/smm enter Gate 7 not tested in CI:** Requires Telegram.
- **Monthly loss cap, pause after four losses, max open positions:** Needs realised R per closed
  trade in `swing_trades`; deferred to next phase.
- **GUE setups, remaining PAPA setups:** Still waiting on definitions of Ungli, BKT, BKP, BBC,
  BBNC from course material.
