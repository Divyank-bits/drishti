# Phase 11 — Reversal Signals as Trades (SMM Trade Plan Backtest): Task List

## What This Phase Builds

Phase 10 measured the reversal score with "did price close ≥ 1% in my direction 5 days later?".
That is not how a trade is taken. The SMM sheet uses an entry, a **stop loss**, a **target**, and
requires **risk:reward above 3**. This phase runs the reversal signals through the same trade
simulation the Phase 7 swing backtester already uses, and reports win rate and expectancy in R.

- Signal source: `scoreBar` in `analysis/reversal-runner.js` (score ≥ 45, with its own `sl`,
  `target`, `rr`). Weekly-trade view (daily candles).
- Trade rules: the Phase 7 rules, reused as they are — entry at the next bar's open, close-based
  stop, target, 40-day time stop, 0.30% round-trip cost, one open trade per symbol and direction.
- Gate: the SMM rule `SWING_MIN_RR` (3) evaluated at the **real entry price** (next open).
- A **control group** shows whether the score adds anything beyond "price is at a level where a
  3:1 trade exists".
- In-sample only. No scoring changes. No weight or threshold changes.

Start from the repo state that has the dynamic support/resistance fix committed
(`REVERSAL_MODEL_VERSION` `'10.1'`). Do not bump the version in this phase.

---

## Rules Fixed Now (before any result is seen)

One configuration, decided here. **Do not add variants, change stops, targets, hold time or the
gate after seeing results.** If a variant seems worth trying, write it in
`PHASE_11_COMPLETE.md` as a suggestion for the user.

**What counts as "worth pursuing"** (pre-registered):
1. The lower end of the 95% interval for mean R of the **LONG** signal trades is above 0, **and**
2. The signal trades' mean R is above the control group's mean R, with the interval of the
   difference above 0.

Anything else is reported as "no evidence of an edge", with the numbers.

---

## Build Order (implement in this sequence)

### Block 1 — Reuse the Phase 7 trade simulation
| # | Task | File |
|---|------|------|
| 1 | Export `simulateExit` and `computeR` from `backtest/swing-backtester.js` (`module.exports = { run, simulateExit, computeR }`). No change to their logic or to `run`. | `backtest/swing-backtester.js` |
| 2 | New module `backtest/reversal-trades.js` exporting `simulateReversalTrades(daily, opts)`. For each symbol: build features, `getTide` (from `buildTideGetter`, weekly config) and the context exactly as `backtestSeries` does. Start at the first bar where Tide is not `null`. | `backtest/reversal-trades.js` |
| 3 | For each bar `i` with `scoreBar(ctx, i) !== null`: direction `BULL` → `LONG`, `BEAR` → `SHORT`. Entry price = open of bar `i + 1`. Stop = the signal's `sl`. Skip if the entry is already beyond the stop. Skip if the target is `null`. | same |
| 4 | R:R gate at the real entry: `abs(target − entry) / abs(entry − stop)` must be **greater than** `config.SWING_MIN_RR`; otherwise skip. Count and report how many signals the gate removed. | same |
| 5 | Exit through `simulateExit(trade, daily, entryBar, 'TARGET_SL', features)`; result through `computeR`. One open trade per symbol and direction (same rule as `run`). | same |
| 6 | **Purge at the in-sample/out-of-sample split.** In-sample signals are those with signal date before the split date. Also exclude any in-sample signal whose latest possible exit (`entryBar + SWING_BT_MAX_HOLD_DAYS`) reaches the split bar, so no in-sample trade uses out-of-sample prices. Report how many were purged. | same |
| 7 | Each trade record: symbol, direction, score, grade, firedSigs, signalDate, entryDate, entryPrice, stopLoss, target, realRR, exitDate, exitPrice, exitReason, holdDays, resultR, `modelVersion`. Write to `backtest-results/YYYY-MM-DD-reversal-trades.ndjson`. | same |

### Block 2 — Control group
| # | Task | File |
|---|------|------|
| 8 | `simulateReversalTrades` also runs a **control**: every in-sample bar where `scoreBarFull` shows the side's score **below** `SIGNAL_THRESHOLD` (45) but the side's `sl` and `target` exist and the gate (task 4) passes at the real entry. LONG control uses the bull side, SHORT control uses the bear side. Same entry, exit, cost, one-at-a-time, purge and Tide-start rules. | `backtest/reversal-trades.js` |
| 9 | Control and signal trades are kept in separate lists in the output and the NDJSON (`group: 'SIGNAL' | 'CONTROL'`). | same |

### Block 3 — Statistics
| # | Task | File |
|---|------|------|
| 10 | `backtest/trade-stats.js`: for a list of trades report trades, win rate with Wilson 95% interval, mean R, median R, average win R, average loss R, profit factor, average hold days, exit-reason mix (`TARGET`, `STOP`, `TIME_STOP`, `END_OF_DATA`). | `backtest/trade-stats.js` |
| 11 | **Interval for mean R by week-block bootstrap**: resample calendar weeks (all trades with a signal date in the same ISO week move together), 2,000 resamples, seeded RNG (seed fixed in config `SWING_BT_BOOTSTRAP_SEED: 20261128`), percentile 2.5 / 97.5. Reason: signals on the same market-wide days are not independent. | same |
| 12 | Interval for the **difference** in mean R (signal minus control) with the same week-block bootstrap, resampling weeks once and computing both groups from the same resample. | same |
| 13 | Verdict function implementing the pre-registered rule above. Output one of `EDGE FOUND`, `NO EVIDENCE OF EDGE`, `NOT ENOUGH TRADES` (fewer than `SWING_BT_MIN_TRADES` trades in the LONG signal group). | same |

### Block 4 — CLI
| # | Task | File |
|---|------|------|
| 14 | `reversal-trades.js` (root) + npm script `reversal:trades`. Options: `--symbols ALL|A,B,C` (default `ALL` = the `ALL_SYMS` list plus `WIPRO`), `--sample IS` (only `IS` is accepted in this phase; `OOS` and `BOTH` print a message that out-of-sample is not run here and exit). | `reversal-trades.js`, `package.json` |
| 15 | Per-symbol line: rows loaded, first and last date, bars evaluated, signals, signals removed by the R:R gate, purged, trades. A symbol whose last candle is more than 10 calendar days old is marked `STALE` and **excluded** with a visible warning; a symbol with no data is `NO DATA`. | same |
| 16 | Pooled output for LONG and SHORT, each with SIGNAL and CONTROL tables from task 10, the intervals from tasks 11–12, the verdict, and a score-bucket table (45–54, 55–64, 65+) of mean R and trade count for SIGNAL trades. | same |
| 17 | Print the assumptions block at the top of every run: entry rule, stop mode, 40-day time stop, 0.30% cost, gate value, cost model. | same |

### Block 5 — Tests, docs, completion
| # | Task | File |
|---|------|------|
| 18 | `tests/test-phase11.js` + `npm run test:phase11`. Cases: (a) LONG hits target → R ≈ +RR − cost; (b) LONG hits stop → ≈ −1 − cost; (c) stop and target in the same bar → stop; (d) entry gaps beyond the stop → skipped; (e) the gate uses the real entry price, not the signal close; (f) a signal with a `null` target → no trade; (g) in-sample signal within 40 bars of the split → purged; (h) one open trade per symbol and direction; (i) control group never includes a bar with score ≥ 45; (j) week-block bootstrap is deterministic for a fixed seed and its interval contains the mean on a synthetic sample; (k) stale symbol is excluded and reported; (l) verdict function returns each of its three outcomes on crafted inputs. | `tests/test-phase11.js` |
| 19 | `test:phase7`, `test:phase8`, `test:phase10`, `test:phase11` must pass. | — |
| 20 | Write `PHASE_11_COMPLETE.md`: assumptions, per-symbol data lines, pooled tables, intervals, the verdict, how many signals each filter removed, any suggestions for variants (not run). Update `CLAUDE.md`. | docs |

---

## Gates (all must pass before PHASE_11_COMPLETE.md)

| Gate | What it tests |
|------|--------------|
| Gate 1 | `test:phase7`, `test:phase8`, `test:phase10`, `test:phase11` pass |
| Gate 2 | `simulateExit` and `computeR` are reused from the swing backtester; their logic is unchanged (`git diff` on them is export-only) |
| Gate 3 | The gate uses the real entry price; trades with a `null` target are skipped |
| Gate 4 | No in-sample trade has an exit date on or after the split date |
| Gate 5 | The control group contains no bar with score ≥ 45 |
| Gate 6 | Intervals come from the week-block bootstrap with a fixed seed; two runs print identical numbers |
| Gate 7 | Stale symbols are excluded with a visible warning |
| Gate 8 | `--sample OOS` and `--sample BOTH` are refused |

**⛔ STOP after Gate 8.** Run `npm run reversal:trades -- --sample IS --symbols ALL`. Show the user the assumptions block, the per-symbol lines, the pooled LONG and SHORT tables for SIGNAL and CONTROL, the intervals, and the verdict. Wait for confirmation. Do not run out-of-sample.

---

## Open Questions (defaults are used unless the user says otherwise)

| # | Question | Default |
|---|----------|---------|
| 1 | SHORT trades in cash-market stocks cannot be held overnight; they need futures. Keep SHORT results for stocks, or report SHORT for indices only? | Report all, label SHORT as "needs futures" |
| 2 | The 40-day time stop (`SWING_BT_MAX_HOLD_DAYS`) is an existing Phase 7 assumption, much longer than the 5-day view used in Phase 10. | Unchanged |
| 3 | The engine's target can be a dynamic level (BB band, EMA50) when no major pivot level exists. | Unchanged; the R:R > 3 gate removes most near targets |
| 4 | The swing backtester's own in-sample trades can exit into out-of-sample bars (no purge). Not changed in this phase. | Noted in `PHASE_11_COMPLETE.md` |

---

## Not In This Phase

| Item | Why |
|---|---|
| Out-of-sample run | One look, after the user has decided what to test |
| Changes to signals, weights, thresholds, stops, targets, hold time | The rules above are fixed before the result |
| Data sync fixes for symbols that stop on 2024-07-05 | Stale symbols are excluded visibly instead |
| Telegram alerts for reversal signals | Not validated |
| Grouping checks by type on the dashboard | Separate change |
