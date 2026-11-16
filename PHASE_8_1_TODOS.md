# Phase 8.1 — Swing Scanner Fixes & `/smm why`: Task List

## What This Phase Builds

Corrections to the Phase 7/8 swing code found in review of commit `f4bdaa7`, plus one new
Telegram command that shows the full checklist for a stock.

1. Fix the risk:reward value reported by every setup (currently ~25,000,000,000 for a true RR of 4).
2. Make alerts carry their backtest evidence, and hide setups whose backtest is negative.
3. Tighten the Sandwich setup to match the course rule.
4. Add `/smm why SYMBOL` — the checklist read-out, triggered or not.
5. Fix two `/smm enter` journal problems.
6. Correct the docs.

**No new setups, no new indicators, no threshold changes.** The "no tuning" and "no lookahead"
rules from `PHASE_7_TODOS.md` still apply.

---

## Background: What Is Wrong Today

| # | Problem | Where |
|---|---------|-------|
| A | `_result()` calls `riskReward(null, stop, target)`. With a null entry the helper uses `stop ± 1e-9` as the reference, so risk ≈ 0 and RR explodes. Setups gate on a correct local value, and the backtester recomputes RR, so trades are right — but `result.riskReward` is garbage, and the scanner sorts by it and prints it. | `strategies/swing/base.swing-setup.js` |
| B | `result.asOf` is always `null`. The scanner reports `asOf` as today's date, not the date of the candle it evaluated. | base setup, `intelligence/swing-scanner.js` |
| C | The scanner sends every TRIGGERED signal. It never reads `setup_stats`, so setups that lost money in the backtest (all SHORT setups in the in-sample run) alert exactly like the others. | `intelligence/swing-scanner.js`, `notifications/telegram.js` |
| D | Sandwich: the alternating run only has to start within the last 10 bars. It can end several bars before the breakout candle, so the trigger is not "the next candle" as PAPA #7 says. | `strategies/swing/sandwich.swing-setup.js` |
| E | `/smm SYMBOL` answers "No TRIGGERED signals" for a symbol with no stored candles, and gives no reason when a setup did not trigger. | `notifications/telegram.js` |
| F | `/smm enter X setup LONG` falls back to the SHORT signal when no LONG exists, and always logs the last close as the entry price. | `notifications/telegram.js` |
| G | `PHASE_7_COMPLETE.md` expands BKT, BKP and BBC as "Breakout", "Breakdown Point", "BB channel". Those meanings are guesses; the course material does not define them. There is no `PHASE_8_COMPLETE.md`. | docs |

---

## Build Order (implement in this sequence)

### Block 1 — Correct RR and candle date on every result
| # | Task | File |
|---|------|------|
| 1 | Make `evaluate()` a template method in the base class: it calls the subclass's `_evaluate(ctx)`, then stamps `asOf = daily[i].date` and, when `stopLoss` and `target` are both set, `riskReward = riskReward(daily[i].close, stopLoss, target, direction)`; otherwise `null`. Rename each setup's `evaluate` to `_evaluate`. Setups can then never forget either field. | `strategies/swing/base.swing-setup.js`, all six `*.swing-setup.js` |
| 2 | `riskReward(entry, stop, target, direction)` returns `null` when `entry` is `null`. Remove the `1e-9` branch. | `strategies/swing/base.swing-setup.js` |
| 3 | Registry validation: accept a setup that implements `_evaluate`. | `strategies/swing/registry.js` |
| 4 | Scanner: `signal.asOf` = the candle date. Return `asOf` = the latest candle date across symbols. Add `staleSymbols`: symbols whose last candle is more than 4 calendar days old. | `intelligence/swing-scanner.js` |
| 5 | Tests: for every setup's TRIGGERED fixture, `result.riskReward` equals `|target − close| / |close − stop|` within 1e-9 and is greater than `SWING_MIN_RR`; `result.asOf` equals the fixture candle's date; `riskReward(null, …)` is `null`. | `tests/test-phase7-setups.js` |

### Block 2 — Sandwich matches PAPA #7
| # | Task | File |
|---|------|------|
| 6 | The alternating run must **end at bar `i − 1`** (the candle immediately before the breakout candle) and contain at least 4 candles. Walk backward from `i − 1` while colours alternate; that run is the sandwich. Range check (≤ 2 × ATR14) and trigger are unchanged. | `strategies/swing/sandwich.swing-setup.js` |
| 7 | Tests: a fixture where a valid alternating run ended 3 bars before the breakout bar must now return `NONE`. Existing positive fixtures still trigger. | `tests/test-phase7-setups.js` |
| 8 | Re-run `npm run swing:backtest` (in-sample only). Record Sandwich trade count and average R before and after in the completion doc. Do not adjust anything in response to the numbers. | — |

### Block 3 — Alerts carry backtest evidence
| # | Task | File |
|---|------|------|
| 9 | Add `readSetupStats(setupId, direction, exitMode)` → `{ IS: row|null, OOS: row|null }`. | `data/db.js` |
| 10 | Add `tierFor(stats)` (pure): **NEGATIVE** when the IS or OOS row exists, is not `low_sample`, and has `expectancy_r <= 0`. **VALIDATED** when both rows exist, neither is `low_sample`, and both have `expectancy_r > 0`. **UNPROVEN** otherwise (no rows, low sample, or out-of-sample not run). | `core/risk.js` |
| 11 | Add config `SWING_ALERT_HIDE_NEGATIVE` (default `true`, env-overridable). | `config.js` |
| 12 | Scanner attaches `stats` and `tier` to each signal, using `exit_mode = config.SWING_BT_EXIT_MODE`. Sort by tier (VALIDATED, UNPROVEN, NEGATIVE), then by RR descending. Return `hiddenCount`. `scan(symbols, setupIds, { includeNegative })`. | `intelligence/swing-scanner.js` |
| 13 | Signal card (format below). When `hiddenCount > 0` add the line `N signal(s) hidden: negative backtest. Send /smm all to see them.` Send swing messages as plain text (no `parse_mode`) so setup ids and brackets cannot break Markdown. | `notifications/telegram.js` |
| 14 | `/smm all` and `/smm all SYMBOL` — same scan with `includeNegative: true`. Update `/help` and the command list. | `notifications/telegram.js` |
| 15 | Tests: `tierFor` for each of the three tiers and the low-sample edge; NEGATIVE signals are absent by default and present with `includeNegative`; ordering. | `tests/test-phase8.js` |

### Block 4 — `/smm why SYMBOL [SETUP_ID]`
| # | Task | File |
|---|------|------|
| 16 | Export `hatDetail(daily, features, i)` → `{ tide, wave: 'BUY'|'SELL'|'NONE', hat }`. `hatAt` becomes a thin wrapper over it. | `strategies/swing/base.swing-setup.js` |
| 17 | `smm-checklist`: push `tide` and `wave` rows **before** the hat early-return, so a non-matching hat still returns rows explaining why. | `strategies/swing/smm-checklist.swing-setup.js` |
| 18 | `explain(symbol, setupIds)` → `{ symbol, asOf, close, hat, results }` where `results` holds every setup × direction result (all states, with rows, `blockedBy`, stop, target, RR, tier, stats). Does not emit signal events and does not write to the journal. | `intelligence/swing-scanner.js` |
| 19 | On-demand data: for `/smm SYMBOL`, `/smm all SYMBOL` and `/smm why SYMBOL`, if the symbol has fewer than 30 stored candles or its last candle is more than 4 calendar days old, `await sync(symbol)` first. If there is still no data, reply `No daily data for SYMBOL — check the symbol name.` | `notifications/telegram.js` |
| 20 | `/smm why` handler and formatter (format below). Split into several messages if the text exceeds 3,500 characters. | `notifications/telegram.js` |
| 21 | Tests: `explain` returns 12 results (6 setups × 2 directions) for a fixture symbol; a non-matching hat still yields `tide` and `wave` rows; no journal line is written. | `tests/test-phase8.js` |

### Block 5 — `/smm enter` journal fixes
| # | Task | File |
|---|------|------|
| 22 | Remove the opposite-direction fallback. If there is no signal in the requested direction, reply so and log nothing. | `notifications/telegram.js` |
| 23 | Accept an optional fill price: `/smm enter SYMBOL SETUP_ID LONG|SHORT [PRICE]`. Log `PRICE` as the entry when given, else the last close. Recompute shares and RR from the logged entry and show them in the confirmation. | `notifications/telegram.js` |
| 24 | Tests for both. | `tests/test-phase8.js` |

### Block 6 — Docs
| # | Task | File |
|---|------|------|
| 25 | Undefined Terms table: list Ungli, BKT, BKP, BBC, BBNC with **no expansions**, and the note "meaning not given in the course material". Add the Sandwich before/after numbers and the RR display fix under a "Phase 8.1 corrections" heading. | `PHASE_7_COMPLETE.md` |
| 26 | Write the Phase 8 completion doc: what Phase 8 built (scanner, `/smm` commands, sizing, journal), the 8.1 fixes, test counts, known limitations. | `PHASE_8_COMPLETE.md` |
| 27 | Update the build table and commands list (`/smm all`, `/smm why`). | `CLAUDE.md` |

---

## Message Formats (plain text)

**Signal card**

```
🟢 RELIANCE | Sandwich Breakout | LONG | UNPROVEN
Candle 2026-11-13 · last close 1412.50
Stop 1391.00 · Target 1480.00 · RR 3.1
Size 232 shares (capital 3,27,700) at 1% risk
Backtest IS: 197 trades, 35% win, +0.77R · OOS: not run
Entry is the next open. Recheck RR at your fill price.
```

**`/smm why RELIANCE`**

```
RELIANCE · candle 2026-11-13 · close 1412.50
Tide (weekly): UP · Wave (daily): NONE · Hat: NONE

SMM Decision Check List
  LONG  NONE
    ✓ Tide: UP
    ✗ Wave: no Stochastic crossover in last 3 candles
  SHORT NONE
    ✗ Tide: UP

Sandwich Breakout
  LONG  WATCH (blocked: RR_GATE) · stop 1391.00 · target 1440.00 · RR 1.3
    ✓ 4+ alternating candles in range
    ✓ Close above previous high
  SHORT NONE
    ✗ no sandwich range found
...
```

Row marks: `✓` PASS, `✗` FAIL, `–` NA, `?` JUDGMENT.

---

## Out-of-Sample Rule

The Sandwich change alters setup logic. Before running `--sample OOS` or `BOTH`, check
`setup_stats` for existing `sample = 'OOS'` rows.

- **None:** nothing to do. The user runs out-of-sample once, after this phase is confirmed.
- **Some exist:** stop and tell the user. The held-out data has already been seen once, so a
  second run after a logic change is no longer a clean test; say so in `PHASE_8_COMPLETE.md`.

Do not run out-of-sample yourself in this phase.

---

## Gates (all must pass before PHASE_8_COMPLETE.md)

| Gate | What it tests |
|------|--------------|
| Gate 1 | `npm run test:phase6`, `test:phase7`, `test:phase8` all pass |
| Gate 2 | Every TRIGGERED fixture reports the hand-computed RR and the candle date |
| Gate 3 | Lookahead test still passes for all six setups after the `_evaluate` rename |
| Gate 4 | Sandwich returns `NONE` when the run does not end at bar `i − 1` |
| Gate 5 | A NEGATIVE-tier signal is hidden by default and shown by `/smm all` |
| Gate 6 | `/smm why` prints all six setups in both directions for a synced symbol, and a clear message for an unknown symbol |
| Gate 7 | `/smm enter X setup LONG` with only a SHORT signal logs nothing |

**⛔ STOP after Gate 7.** Show the user one real `/smm` card and one real `/smm why` output
and wait for confirmation.

---

## Not In This Phase

| Item | Why |
|---|---|
| Monthly loss cap, pause after four losses, max open positions | Needs realised R per closed trade in `swing_trades`; next phase |
| GUE setups, remaining PAPA setups | Still waiting on definitions of Ungli, BKT, BKP, BBC, BBNC |
| Claude confirmation of `JUDGMENT` rows | Next phase |
| Using Bollinger Bands, ADX, Heikin Ashi in setups | No course rule coded for them yet |
