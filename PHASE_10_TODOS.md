# Phase 10 — Reversal Confluence: Correctness & Honest Backtest: Task List

## What This Phase Builds

Corrections to the reversal confluence engine added in commit `78cf287`
(`analysis/reversal-confluence.js`, `report-server.js`, `scan-reversal.js`), plus a backtest report
that shows whether the score beats chance.

1. Make every signal score only for the side it belongs to.
2. Apply the "two candles are not a support" rule everywhere (3-touch major levels).
3. Remove lookahead from the higher-timeframe Tide, and make the live scan use the same Tide.
4. Make divergence a statement about the current candle, not a stale pivot.
5. Report hit rate against the base rate, de-duplicated, in-sample first, pooled across symbols.
6. Small fixes (R:R floor, stale comments, untrack the database file).

**No weight changes. No threshold changes. No new signals.** Every point value, the 45/65 grade
cut-offs, and the 1% outcome threshold stay exactly as in `78cf287`. This phase fixes what the
score *counts*, not how much it is worth. The "no tuning" and "no lookahead" rules from
`PHASE_7_TODOS.md` apply.

**Expect lower numbers.** The Tide lookahead is currently flattering the backtest, and three
signals currently add points to the wrong side. Report whatever comes out. If the engine does not
beat the base rate, say so in `PHASE_10_COMPLETE.md`. Do not adjust weights to improve it.

---

## Decisions Already Made By The User

| Decision | Value |
|---|---|
| A level is major only with **3 or more** touches. Two candles do not make a support. | `SWING_LEVEL_MAJOR_TOUCHES: 3` (already applied in `swings.js` as a hard-coded `3`; this phase makes it config and applies it consistently) |

---

## Background: What Is Wrong Today

| # | Problem | Where |
|---|---------|-------|
| A | `body-size` uses `Math.abs(close − open)`, so a large red candle gives the **bull** side "strong bullish body" +8. | `reversal-confluence.js` §9 |
| B | `volume-spike` scores on both bull and bear sides regardless of candle colour. | §8 |
| C | `fibonacci` (retracement ≥ 61.8%) scores +10 on both sides on every bar where it is true. It does not check which way the last leg went. On a synthetic series it fired on ~55% of bars for both sides at once. | §5 |
| D | `levelsAt` now uses `touches >= 3`, but the scorer still falls back to 2-touch levels and gives them +10 (lines 112–115). The six swing setups also call `levelsAt`; their stored in-sample stats in `setup_stats` were computed under the old 2-touch rule. | `reversal-confluence.js`, `analysis/swings.js`, `setup_stats` |
| E | `buildTideGetter` matches the bar to the higher-TF candle with `k <= hKey`. That includes the **same** week / month / year, whose close is in the future. Backtest only. | `report-server.js` |
| F | The live scan (`report-server.js` ~line 429) and `scan-reversal.js` call `reversalConfluence` with **no Tide**. The live score is therefore not the score that was backtested. | `report-server.js`, `scan-reversal.js` |
| G | For Monthly and Yearly trade views the Tide comes from monthly / yearly candles, but `trendAt` needs EMA50 on that series. With 5 years of monthly candles EMA50 exists for only the last ~10 bars; with yearly candles it never exists. `trendAt` returns `'SIDEWAYS'` for null EMAs, so Tide silently scores 0 and looks like a real "sideways". | `report-server.js`, `swings.js` |
| H | `detectDivergence` takes the last two known pivots with no recency check. A divergence stays true until the next pivot is confirmed (observed: ~13 bars per episode, over half of flagged bars more than 10 bars after the low) and stays true even after price makes a new low beyond the divergence low. | `analysis/divergence.js` |
| I | The backtest reports a hit rate with no base rate, counts consecutive bars of one setup as separate trades, shows out-of-sample data with no limit on how often it is viewed, and runs one symbol at a time (small samples). | `report-server.js` |
| J | Stop = candle low/high, so a tiny candle makes R:R huge. | `reversal-confluence.js` |
| K | Header comments are stale (say HIGH ≥ 60 / MODERATE ≥ 40, Wave +12/−10, Tide ±15; code uses 65/45, +15/−12, +20/−25). | `reversal-confluence.js` |
| L | `drishti.db`, `drishti.db-shm`, `drishti.db-wal` are tracked in git although `.gitignore` lists them. | repo root |

---

## Build Order (implement in this sequence)

### Block 1 — Direction-correct signals
| # | Task | File |
|---|------|------|
| 1 | `body-size`: bull side fires only when `close > open`; bear side only when `close < open`. Points unchanged (4 / 8). | `analysis/reversal-confluence.js` |
| 2 | `volume-spike`: bull side fires only when the candle is bullish; bear side only when bearish. Points unchanged (5 / 8 / 10). | same |
| 3 | `retracementAt` returns an extra field `legDirection`: `'UP'` when the last known pivot high is later than the last known pivot low, else `'DOWN'`. Existing fields and callers (SMM checklist) are unchanged. | `analysis/fibonacci.js` |
| 4 | `fibonacci`: bull side fires only when `legDirection === 'UP'` (a pullback after an up-leg) and retracement ≥ 61.8%; bear side only when `legDirection === 'DOWN'` (a bounce after a down-leg) and retracement ≥ 61.8%. Points unchanged (10). | `analysis/reversal-confluence.js` |
| 5 | Tests: red candle with large body and 2× volume → bull `body-size` and `volume-spike` not fired, bear fired; mirror for green; `fibonacci` fires on exactly one side for a hand-built up-leg and for a down-leg; `retracementAt` returns the right `legDirection`. | `tests/test-phase10.js` |

### Block 2 — One definition of "major level"
| # | Task | File |
|---|------|------|
| 6 | Add `SWING_LEVEL_MAJOR_TOUCHES: 3` to config, tagged `(user decision: two candles do not make a support)`. `levelsAt` reads it instead of the hard-coded `3`. Fix the `levelsAt` docstring (it still says "2+ touches"). | `config.js`, `analysis/swings.js` |
| 7 | Remove the 2-touch fallback in the scorer. Only levels where `major` is true count as pivot support / resistance. Keep `_touchPoints` as is (a window-extreme level with fewer than 3 touches still scores 10 — see Open Question 2). | `analysis/reversal-confluence.js` |
| 8 | **Before changing anything else in this block**, read and save the current `setup_stats` rows (in-sample) to `backtest-results/setup_stats_before_phase10.json`. Then re-run `npm run swing:backtest` and record before/after trade counts, win rate and expectancy per setup in `PHASE_10_COMPLETE.md`. | `backtest-results/`, `PHASE_10_COMPLETE.md` |
| 9 | Tests: a level with 2 pivot touches is not returned as `major`; with 3 it is; the scorer gives `pivot-support` no points for a 2-touch level and 13 for a 3-touch level. | `tests/test-phase10.js` |

### Block 3 — Tide without lookahead, one scoring path for live and backtest
| # | Task | File |
|---|------|------|
| 10 | Create `analysis/reversal-runner.js` exporting `TF_CONFIG` (moved from `report-server.js`), `buildTideGetter`, `scoreBar(ctx, i)` and `scanSeries(daily, tf)`. `report-server.js` (backtest **and** live scan) and `scan-reversal.js` call these and nothing else. No duplicated scoring calls remain. | `analysis/reversal-runner.js`, `report-server.js`, `scan-reversal.js` |
| 11 | Tide rule: for a bar in period P, use the trend of the **last completed higher-TF candle strictly before P** (`k < hKey`, never `<=`). Weekly trade: last completed week before the bar's ISO week. Monthly trade: last completed month before the month of the week's Monday. Yearly trade: last completed year before the bar's year. | `analysis/reversal-runner.js` |
| 12 | Tide returns `null` (not `'SIDEWAYS'`) when the higher-TF EMA50 is not available at that candle. A `null` Tide scores 0 and the dashboard shows **"Tide n/a"** instead of "sideways". Do not invent a different Tide definition for Monthly / Yearly views (Open Question 1). | `analysis/reversal-runner.js`, `report-server.js` |
| 13 | Live scan cards show Tide and the same `levelLookback` the backtest uses for that timeframe. | `report-server.js`, `scan-reversal.js` |
| 14 | Tests: (a) change every candle after bar `i` — Tide at `i` and score at `i` are unchanged; (b) a Monday bar gets the trend of the previous completed week, not its own week; same for month and year; (c) `scoreBar` called from the live path and the backtest path on identical data returns identical scores; (d) a series with too little higher-TF history returns `null` Tide. | `tests/test-phase10.js` |

### Block 4 — Divergence about the current candle
| # | Task | File |
|---|------|------|
| 15 | `detectDivergence` also returns `p2Index` and `p2Price` for each side (the more recent pivot). | `analysis/divergence.js` |
| 16 | Add `SWING_DIV_MAX_AGE_BARS: 15` to config `[assumption: pivot confirms after 5 bars, then 10 more]`. In the scorer, a divergence counts only when `i − p2Index ≤ SWING_DIV_MAX_AGE_BARS`. | `config.js`, `analysis/reversal-confluence.js` |
| 17 | A bullish divergence is cancelled if any low in `(p2Index, i]` is below `p2Price`; a bearish one if any high in that range is above `p2Price`. (Price has made a new extreme, so the divergence has failed.) | `analysis/reversal-confluence.js` |
| 18 | Apply to both RSI and Stochastic divergence. Quality filters (≥ 1% price move, ≥ 5 oscillator points, ≥ 8 bars apart) unchanged. | same |
| 19 | Tests: divergence 10 bars after p2 counts; 20 bars after does not; a new lower low after p2 cancels a bullish one; mirror for bearish. | `tests/test-phase10.js` |

### Block 5 — Backtest that shows whether the score beats chance
| # | Task | File |
|---|------|------|
| 20 | `analysis/reversal-runner.js` exports `backtestSeries(daily, tf, opts)`. The dashboard and the new CLI both use it. For every bar after warm-up it computes the **base rate**: the share of all bars with a forward move ≥ +1% and the share ≤ −1% over the timeframe's `fwdBars`. | `analysis/reversal-runner.js` |
| 21 | **De-duplicate:** after a signal in one direction, ignore further same-direction signals for the next `fwdBars` bars, so outcome windows do not overlap. Report both raw count and de-duplicated count. Hit rates use the de-duplicated set. | same |
| 22 | For each direction report: signals, hits, hit rate, **base rate**, **edge = hit rate − base rate**, average directional move (% in the signal's direction), and a `LOW_SAMPLE` flag when signals < `SWING_BT_MIN_TRADES`. | same |
| 23 | **Score-bucket table:** hit rate and average directional move for scores 45–54, 55–64, 65–79, 80+. This shows whether a higher score actually predicts more. | same |
| 24 | **In-sample by default.** Split by date with `SWING_BT_OOS_FRACTION` (most recent 30% held out). The dashboard shows in-sample only. Out-of-sample needs `&sample=OOS` (or `BOTH`) and every such view appends one line to `backtest-results/reversal-oos-views.ndjson` with timestamp, symbol, timeframe and `REVERSAL_MODEL_VERSION`. | `report-server.js` |
| 25 | Add `REVERSAL_MODEL_VERSION` (string, start `'10.0'`) exported from `reversal-confluence.js`. It must be bumped by hand on any change to signal logic or weights. | `analysis/reversal-confluence.js` |
| 26 | New CLI `reversal-backtest.js` (+ npm script `reversal:backtest`): `--tf weekly\|monthly\|yearly --sample IS\|OOS\|BOTH --symbols ALL\|A,B,C`. Pools signals across symbols (default `ALL` = every symbol with enough stored candles) and prints the tables from tasks 22–23, plus per-symbol sample sizes. `--sample OOS` or `BOTH` prints the previous OOS views from the ndjson log first. | `reversal-backtest.js`, `package.json` |
| 27 | Tests on a hand-built series with known outcomes: base rate computed correctly; de-duplication drops overlapping signals; edge and average directional move correct; bucket boundaries correct (45 in the first bucket, 65 in the third); `LOW_SAMPLE` set below the minimum. | `tests/test-phase10.js` |

### Block 6 — Small fixes
| # | Task | File |
|---|------|------|
| 28 | R:R floor: add `SWING_REV_MIN_RISK_ATR: 0.5` `[assumption]`. If `close − low` (bull) or `high − close` (bear) is smaller than `0.5 × ATR14`, place the stop at `close ∓ 0.5 × ATR14` and report that stop. R:R uses the reported stop. | `config.js`, `analysis/reversal-confluence.js` |
| 29 | Replace the stale header comment with the real values (HIGH ≥ 65, MODERATE ≥ 45; Tide +20/−25; Wave +15/−12). Add a test that asserts the grade cut-offs. | `analysis/reversal-confluence.js`, `tests/test-phase10.js` |
| 30 | `git rm --cached drishti.db drishti.db-shm drishti.db-wal` (the files stay on disk; `.gitignore` already lists them). **Do not rewrite git history.** Tell the user the old commits still contain the file (Open Question 5). | repo |

### Block 7 — Tests, docs, completion
| # | Task | File |
|---|------|------|
| 31 | Add `npm run test:phase10`. Make sure `test:phase7`, `test:phase8` and `test:phase10` all pass. | `package.json`, `tests/test-phase10.js` |
| 32 | Update `REVERSAL_CONFLUENCE.md`: directional rules for body / volume / Fibonacci, the Tide rule and "Tide n/a", divergence age and cancellation, 3-touch major levels, R:R floor, and the hit-rate section (base rate, de-duplication, in-sample first, score buckets). | `REVERSAL_CONFLUENCE.md` |
| 33 | Write `PHASE_10_COMPLETE.md`: what changed, the swing-setup before/after table (task 8), the pooled in-sample result for each timeframe that has enough data, and an honest verdict on edge versus base rate. Update `CLAUDE.md`. | docs |

---

## Out-of-Sample Rule

Signal logic changes in this phase (Blocks 1–4), so any earlier out-of-sample look at the
reversal score is no longer a clean test.

- Do **not** run `--sample OOS` or `BOTH` in this phase, neither for the swing backtest nor for
  the reversal backtest.
- Check `setup_stats` for existing `sample = 'OOS'` rows. If some exist, say so in
  `PHASE_10_COMPLETE.md`: the held-out data has already been seen once for those setups.
- The user runs out-of-sample once, after this phase is confirmed.

---

## Gates (all must pass before PHASE_10_COMPLETE.md)

| Gate | What it tests |
|------|--------------|
| Gate 1 | `npm run test:phase7`, `test:phase8`, `test:phase10` all pass |
| Gate 2 | A red candle with large body and high volume scores for the bear side only; Fibonacci fires on exactly one side |
| Gate 3 | No 2-touch level is scored anywhere; `levelsAt` reads `SWING_LEVEL_MAJOR_TOUCHES`; swing before/after table recorded |
| Gate 4 | Changing all candles after bar `i` leaves the Tide and the score at `i` unchanged; Tide uses the last completed higher-TF candle |
| Gate 5 | Live scan, `scan-reversal.js` and the backtest produce the same score for the same bar (one shared path) |
| Gate 6 | A divergence older than `SWING_DIV_MAX_AGE_BARS`, or cancelled by a new extreme, does not score |
| Gate 7 | The backtest output shows base rate, edge, de-duplicated counts, score buckets and `LOW_SAMPLE`; out-of-sample views are logged and off by default |
| Gate 8 | `git ls-files` no longer lists the three `drishti.db*` files; the files still exist locally |

**⛔ STOP after Gate 8.** Run `node sync-daily.js` for the NIFTY 50 universe (free NSE bhavcopy,
no API key), then run `npm run reversal:backtest -- --tf weekly --sample IS --symbols ALL`.
Show the user: the pooled table, the score-bucket table, and one live-scan card with its Tide
line. Wait for confirmation before marking the phase complete.

---

## Open Questions (defaults are used unless the user says otherwise)

| # | Question | Default used |
|---|----------|-------------|
| 1 | Tide for Monthly and Yearly trade views needs EMA50 on monthly / yearly candles, which the stored history cannot provide (Yearly never, Monthly mostly not). Keep Tide as "n/a" for those views, or define a shorter higher-TF trend rule? | Show "Tide n/a" and score 0; do not invent a rule |
| 2 | A level that is major only because it is the highest high / lowest low of the window (fewer than 3 touches) still scores 10. Should that count under the 3-touch rule? | Unchanged (scores 10) |
| 3 | Is a Tide from the **last completed** higher-TF candle acceptable, or should it use the **forming** weekly candle built from bars up to today? | Last completed (never uses unfinished data) |
| 4 | `SWING_DIV_MAX_AGE_BARS` 15 and `SWING_REV_MIN_RISK_ATR` 0.5 are assumptions. | As stated |
| 5 | The committed `drishti.db` is still in git history of a public repo. If it holds anything the user wants private, history needs rewriting; that is the user's decision. | Untrack only |

---

## Not In This Phase

| Item | Why |
|---|---|
| Changing any weight or threshold | Would be tuning on data already seen; decide after the pooled in-sample table and a single out-of-sample look |
| Combining the reversal score with the swing scanner's setups | Two separate engines; decide after the reversal score shows an edge |
| Telegram alerts for reversal signals | Same reason |
| Realised-R storage, monthly loss cap, pause after four losses, max open positions | Separate risk-module phase |
| GUE setups, remaining PAPA setups | Still waiting on definitions of Ungli, BKT, BKP, BBC, BBNC |