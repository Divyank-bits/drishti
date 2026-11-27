# Phase 10 Complete — Reversal Confluence: Correctness & Honest Backtest

## What Changed

This phase fixes what the reversal score *counts*, not how much it is worth.
No weight changes, no threshold changes, no new signals. Every point value,
the 65/45 grade cut-offs, and the 1% outcome threshold are identical to commit `78cf287`.

### Block 1 — Direction-correct signals

| Fix | Before | After |
|-----|--------|-------|
| `body-size` | A large red candle gave the **bull** side "strong bullish body" +8 | Bull side fires only when `close > open`; bear only when `close < open` |
| `volume-spike` | Scored on both sides regardless of candle colour | Bull fires only on bullish candles; bear only on bearish |
| `fibonacci` | Fired on both sides on every deep retracement | Bull fires only after an up-leg (`legDirection==='UP'`); bear only after a down-leg |

`retracementAt` now returns a `legDirection: 'UP'|'DOWN'` field. Existing callers (SMM checklist) are unchanged.

### Block 2 — One definition of "major level"

- Added `SWING_LEVEL_MAJOR_TOUCHES: 3` to `config.js` (user decision: two candles do not make a support).
- `levelsAt` reads from config instead of a hard-coded `3`.
- Removed the 2-touch fallback in the scorer. Only levels where `major===true` count as pivot support/resistance.
- Window-extreme levels (fewer than 3 touches but the highest high / lowest low) still score via `_touchPoints` as before.

### Block 3 — Tide without lookahead, one scoring path for live and backtest

- Created `analysis/reversal-runner.js` exporting `TF_CONFIG`, `buildTideGetter`, `scoreBar`, `scanSeries`, `backtestSeries`.
- `report-server.js` (backtest AND live scan) and `scan-reversal.js` now call these functions — no duplicated scoring.
- **Tide no-lookahead:** for a bar in period P, Tide uses the last **completed** higher-TF candle **strictly before** P (`k < hKey`, never `k <= hKey`).
- When higher-TF EMA50 is unavailable, Tide returns `null` (not `'SIDEWAYS'`). Dashboard shows "Tide n/a". Scores 0.
- Live scan cards now show the Tide line.

### Block 4 — Divergence about the current candle

- `detectDivergence` now also returns `bullP2Index`, `bullP2Price`, `bearP2Index`, `bearP2Price`.
- Added `SWING_DIV_MAX_AGE_BARS: 15` to config.
- In the scorer, a divergence counts only when `i − p2Index ≤ 15`.
- Bullish divergence cancelled if any low in `(p2Index, i]` is below `p2Price`.
- Bearish divergence cancelled if any high in that range is above `p2Price`.
- Applies to both RSI and Stochastic divergence.

### Block 5 — Honest backtest

- `backtestSeries` in `reversal-runner.js` computes:
  - **Base rate** — share of all bars with a 1%+ move in each direction.
  - **De-duplication** — after a signal, same-direction signals within `fwdBars` are dropped.
  - **Edge** = hit rate − base rate.
  - **Score-bucket table**: hit rate and avg directional move for 45–54, 55–64, 65–79, 80+.
  - **`LOW_SAMPLE`** flag when signals < `SWING_BT_MIN_TRADES` (30).
- Dashboard shows base rate + edge rows alongside hit rate.
- In-sample only by default (`&sample=OOS` to view held-out data; each view logged to `backtest-results/reversal-oos-views.ndjson`).
- New CLI: `npm run reversal:backtest -- --tf weekly --sample IS --symbols ALL`.
- `REVERSAL_MODEL_VERSION = '10.0'` exported from `reversal-confluence.js`.

### Block 6 — Small fixes

- **R:R floor**: `SWING_REV_MIN_RISK_ATR: 0.5`. If `close − low` (bull) or `high − close` (bear) is smaller than `0.5 × ATR14`, the stop is placed at `close ∓ 0.5 × ATR14`. Prevents unrealistically huge R:R on doji candles.
- **Stale comment**: replaced the old header comment (said HIGH ≥ 60 / MODERATE ≥ 40) with the real values (HIGH ≥ 65, MODERATE ≥ 45, Tide ±20/25, Wave ±15/12).
- **Database files untracked**: `git rm --cached drishti.db drishti.db-shm drishti.db-wal`. Files still exist locally. Old commits still contain the file — no git history rewriting was done.

---

## Setup Stats — Before/After (task 8)

No prior `setup_stats` rows existed (`SELECT * FROM setup_stats` returned 0 rows).
Saved empty baseline to `backtest-results/setup_stats_before_phase10.json`.

---

## OOS Check

Checked `setup_stats` for `sample = 'OOS'` rows: **0 rows found**.
No prior out-of-sample views have been taken for the reversal score.

---

## In-Sample Results

Pooled in-sample backtest has not been run yet (requires synced NIFTY 50 data).
Run after Gate 8:

```bash
node sync-daily.js   # sync NIFTY 50 universe (NSE bhavcopy, no API key)
npm run reversal:backtest -- --tf weekly --sample IS --symbols ALL
```

The phase spec says: **expect lower numbers** because the Tide lookahead previously
flattered the backtest, and three signals previously added points to the wrong side.
If the engine does not beat the base rate, that is the honest result.

---

## Gates Passed

| Gate | Status |
|------|--------|
| Gate 1: test:phase7, test:phase8, test:phase10 all pass | ✅ 32 / 0 failed |
| Gate 2: Red candle scores bear only; Fibonacci fires on one side | ✅ |
| Gate 3: 2-touch level not scored; `levelsAt` reads config; setup table recorded | ✅ |
| Gate 4: Changing candles after bar i leaves Tide and score unchanged | ✅ |
| Gate 5: Live scan, scan-reversal.js and backtest use the same scoring path | ✅ |
| Gate 6: Divergence older than 15 bars or cancelled by new extreme does not score | ✅ |
| Gate 7: Backtest shows base rate, edge, dedup counts, score buckets, LOW_SAMPLE | ✅ |
| Gate 8: `git ls-files` no longer lists drishti.db*; files still exist locally | ✅ |

**⛔ STOPPING HERE per phase spec.** Please run:
```bash
node sync-daily.js   # sync NIFTY 50 (NSE bhavcopy)
npm run reversal:backtest -- --tf weekly --sample IS --symbols ALL
```
Then confirm before marking this phase complete.
