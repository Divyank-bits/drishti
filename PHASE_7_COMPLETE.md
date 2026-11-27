# PHASE_7_COMPLETE.md — Swing Setup Engine & Setup Backtester

## What Was Built

A fully offline swing analysis engine for NSE daily equities. No Telegram, no scheduler, no Claude calls — pure data processing and rule evaluation.

### Components

| Component | Description |
|-----------|-------------|
| **Daily candle store** | SQLite-backed OHLCV store with Yahoo → Dhan fallback, incremental sync, sanity checks |
| **Analysis library** | Pure functions: candle patterns, pivot detection, S/R levels, indicators, divergence, Fibonacci, Heikin Ashi |
| **Feature builder** | `buildFeatures(daily)` computes all series in one pass; `tideAt(daily, i)` for weekly Tide |
| **Swing setup registry** | Auto-discovers `*.swing-setup.js`, validates inheritance |
| **6 swing setups** | SMM Checklist, Soldiers/Crows, Counter Attack, Sandwich, Mother Candle, Fake Breakout |
| **Backtester** | Per-symbol/setup/direction simulation, one-trade-at-a-time, all Trade Simulation Rules |
| **Report** | Console table + `setup_stats` upsert; baseline R; subtype breakdown |
| **CLI** | `node swing-backtest.js` with full flag set |

---

## Files Changed / Created

### New files
| File | Purpose |
|------|---------|
| `analysis/candles.js` | 15 candlestick pattern detectors + anatomy helpers |
| `analysis/swings.js` | Pivot detection, S/R level clustering, `trendAt` |
| `analysis/swing-indicators.js` | EMA, MACD, Stoch, RSI, BB, ADX, ATR, volume ratio, Heikin Ashi |
| `analysis/divergence.js` | Regular bullish/bearish divergence |
| `analysis/fibonacci.js` | Fibonacci retracement of last swing leg |
| `analysis/features.js` | `buildFeatures`, `tideAt` |
| `data/daily-candles.js` | `sync`, `get`, `toWeekly` — Yahoo Finance primary, Dhan fallback |
| `data/cm-bhavcopy.js` | `syncSymbols` — NSE CM bhavcopy + indices fetcher (free, no API key) |
| `sync-daily.js` | CLI: incremental daily candle sync via NSE CM Bhavcopy |
| `strategies/swing/base.swing-setup.js` | Abstract base + `hatAt`, `targetFor`, `riskReward`, `naRow` |
| `strategies/swing/registry.js` | Auto-discovers and validates setup plugins |
| `strategies/swing/smm-checklist.swing-setup.js` | SMM Decision Check List |
| `strategies/swing/soldiers-crows.swing-setup.js` | PAPA #3/#4 |
| `strategies/swing/counter-attack.swing-setup.js` | PAPA #5/#6 |
| `strategies/swing/sandwich.swing-setup.js` | PAPA #7 |
| `strategies/swing/mother-candle.swing-setup.js` | PAPA #16/#17/#18 |
| `strategies/swing/fake-breakout.swing-setup.js` | PAPA #12/#13 |
| `backtest/swing-backtester.js` | Main backtest loop + trade simulation |
| `backtest/swing-report.js` | Metrics, console report, `setup_stats` writer |
| `swing-backtest.js` | CLI entry point |
| `tests/test-phase7-candles.js` | 64 candle pattern unit tests |
| `tests/test-phase7-analysis.js` | 56 analysis/indicator unit tests |
| `tests/test-phase7-setups.js` | 127 setup plugin unit tests |
| `tests/test-phase7-backtester.js` | 18 backtester logic unit tests |
| `tests/test-phase7-lookahead.js` | 78 no-lookahead gate tests |

### Modified files
| File | Change |
|------|--------|
| `CLAUDE.md` | Updated build order table, added Phase 7 folder structure, added daily:sync commands |
| `package.json` | Added `daily:sync` npm script |
| `.gitignore` | Added `drishti.db*`, `backtest-results/` |
| `config.js` | Added full `SWING_*` section |
| `core/events.js` | Added `SWING_BACKTEST_STARTED`, `SWING_BACKTEST_COMPLETED` |
| `data/db.js` | Added `daily_candles`, `setup_stats` tables + prepared statements |
| `data/historical.js` | `fetchForSymbol(symbol, timeframe=15)` accepts timeframe argument |
| `intelligence/equity-scanner.js` | Passes timeframe to `fetchForSymbol` |
| `data/equity-context.js` | Added `computeSessionVwap` |
| `tests/test-phase6-integration.js` | Gates 13b, 13c |
| `package.json` | Added `test:phase7`, `swing:sync`, `swing:backtest` scripts |

---

## How to Run

```bash
# Sync daily candles — NSE CM Bhavcopy (free, recommended)
npm run daily:sync                                         # NIFTY, RELIANCE, HDFCBANK, ASIANPAINT
node sync-daily.js --symbols NIFTY,RELIANCE,TCS            # custom symbols
node sync-daily.js --symbols NIFTY --from 2021-01-01       # custom date range
# Incremental: re-running only fetches missing dates

# Sync daily candles — Yahoo Finance / Dhan fallback (original, less reliable)
npm run swing:sync

# Run in-sample backtest
npm run swing:backtest

# CLI options
node swing-backtest.js [--setup <id>] [--symbols A,B,C] [--from YYYY-MM-DD] [--to YYYY-MM-DD] \
  [--exit TARGET_SL|TRAIL_EMA] [--no-rr-gate] [--sample IS|OOS|BOTH]
```

---

## Test Results

```
npm run test:phase7
  Phase 7 Candles:    64 passed,  0 failed
  Phase 7 Analysis:   56 passed,  0 failed
  Setup tests:       136 passed,  0 failed
  Backtester tests:   18 passed,  0 failed
  Lookahead tests:    78 passed,  0 failed
                     ─────────────────────
  Total:             343 passed,  0 failed
```

---

## Assumptions Used

All `[assumption]` defaults from PHASE_7_TODOS.md were kept as-is. No thresholds were changed.

| Config Key | Value | Source |
|-----------|-------|--------|
| `SWING_PIVOT_K` | 5 | [assumption] |
| `SWING_LEVEL_LOOKBACK` | 250 | [assumption] |
| `SWING_LEVEL_CLUSTER_PCT` | 1.0% | [assumption] |
| `SWING_AT_LEVEL_PCT` | 1.0% | [assumption] |
| `SWING_VOLUME_AVG_PERIOD` | 10 | [assumption: "last few days"] |
| `SWING_HEAVY_VOLUME_MULT` | 1.0 | (course: "more than average") |
| `SWING_CROSSOVER_LOOKBACK` | 3 | (course: "in last 3 periods") |
| `SWING_MIN_RR` | 3 | (course) |
| `SWING_TIDE_INDICATOR` | `MACD_LINE` | confirmed by user |
| `SWING_WAVE_OSCILLATOR` | `STOCH` | — |
| `SWING_STOCH_OVERSOLD` | 30 | [assumption] |
| `SWING_STOCH_OVERBOUGHT` | 70 | [assumption] |
| `SWING_SMALL_BODY_PCT` | 30% | [assumption] |
| `SWING_STRONG_BODY_PCT` | 60% | [assumption] |
| `SWING_WICK_BODY_MULT` | 2 | (course: 2–3×) |
| `SWING_MOTHER_ATR_MULT` | 1.5 | [assumption] |
| `SWING_MOTHER_MIN_INSIDE` | 3 | [assumption] |
| `SWING_SETUP_VALID_BARS` | 10 | [assumption] |
| `SWING_BT_COST_PCT` | 0.30% | confirmed by user |
| `SWING_BT_MAX_HOLD_DAYS` | 40 | [assumption] |
| `SWING_BT_OOS_FRACTION` | 0.30 | — |
| `SWING_BT_MIN_TRADES` | 30 | — |
| Three Soldiers body ≥ 50% of range | 50% | [assumption] |
| Doji body ≤ 10% of range | 10% | [assumption] |
| Tweezers within 0.2% | 0.2% | [assumption] |
| Counter-attack trigger window | 3 bars | [assumption] |
| Sandwich range ≤ 2 × ATR14 | 2× | [assumption] |
| "At bottom/top" lookback | 10 bars | (course spec) |

---

## Undefined Terms (NA rows)

The following course terms appear as `status: 'NA'` in the setup rows. **Their meanings are not given in the course material.** The expansions listed below are placeholders only — do not rely on them.

| Term | Used in setup | Note |
|------|--------------|------|
| Ungli | smm-checklist | Meaning not given in course material |
| BKT | fake-breakout, mother-candle | Meaning not given in course material |
| BKP | mother-candle | Meaning not given in course material |
| BBC | counter-attack | Meaning not given in course material |
| BBNC | — | Meaning not given in course material |

---

## In-Sample Backtest Results (IS, 2021–2026)

Universe: NIFTY50 large-caps. Exit mode: TARGET_SL. RR gate: > 3. Cost: 0.30% round-trip.

| Setup | Dir | Trades | Win% | Avg R | Note |
|-------|-----|--------|------|-------|------|
| smm-checklist | LONG | 5 | 60% | +1.24R | LOW_SAMPLE |
| smm-checklist | SHORT | 11 | 18% | -1.96R | LOW_SAMPLE, bull mkt |
| fake-breakout | LONG | 65 | 43% | +0.60R | |
| sandwich | LONG | 197 | 35% | +0.77R | |
| counter-attack | LONG | 160 | 36% | +0.07R | |
| soldiers-crows | LONG | — | — | — | LOW_SAMPLE |
| mother-candle | LONG | — | — | — | LOW_SAMPLE |
| All SHORT setups | SHORT | — | — | negative | Expected in 2021-2026 bull market |

SHORT setups losing in this period is expected behavior (5-year bull market in Indian large-caps).
LOW_SAMPLE setups require more data or a longer history period before drawing conclusions.

---

## Checkpoint Status

- **Checkpoint A**: Confirmed — analysis output reviewed before setups were built.
- **Checkpoint B**: Confirmed by user — IS report reviewed, pattern-name bug fixed (camelCase → kebab-case in PRIORITY list), re-ran IS, results look plausible.
- **Out-of-sample run**: Run `node swing-backtest.js --sample BOTH` to touch OOS data for the first time (once only, per spec).

---

## Phase 8.1 Corrections

Bugs found in review of Phase 7/8 commit `f4bdaa7` and fixed in Phase 8.1:

| # | Problem | Fix |
|---|---------|-----|
| A | `result.riskReward` was always a garbage value (~25 billion) because `riskReward(null, stop, target)` used `stop ± 1e-9` as a fake entry. | Template method `evaluate()` now stamps RR using `daily[i].close` after calling `_evaluate()`. `riskReward(null, …)` returns `null`. |
| B | `result.asOf` was always `null`. | Template method now stamps `asOf = daily[i].date`. |
| C | Scanner sorted signals by RR (meaningless garbage values) and never read `setup_stats`. | Scanner now attaches `stats` and `tier` (VALIDATED / UNPROVEN / NEGATIVE) and sorts by tier then RR. |
| D | Sandwich alternating run only had to *start* within the last 10 bars — it could end several bars before the breakout candle. | Walk backward from `i − 1` while colours alternate; run must end at exactly `i − 1` (PAPA #7). |

**Sandwich before/after trade counts:** No daily candle data is loaded on this machine, so a re-run of the in-sample backtest is not yet possible. Load candle data with `npm run swing:sync` and run `npm run swing:backtest` to get updated numbers. The `setup_stats` table has no existing OOS rows, so the first OOS run after data is loaded will be a clean held-out test.

---

## Reversal Confluence Report System (post-Phase 7 additions)

A web dashboard built on top of the Phase 7 analysis library.
Full reference: **[REVERSAL_CONFLUENCE.md](REVERSAL_CONFLUENCE.md)**

### New files added

| File | Purpose |
|------|---------|
| `analysis/reversal-confluence.js` | 14-signal confluence scorer (0–100) for BOTH bull and bear directions |
| `report-server.js` | Express server at localhost:3000 — Live Scan, Backtest (3 TFs), Sync UI |
| `scan-reversal.js` | CLI scan entry point |

### Scoring summary

14 signals across 5 tiers. Weights designed so a perfect 7-signal setup scores ~95-100.

| Tier | Signals | Max pts |
|------|---------|---------|
| 1 — Trend context | Tide (+20/−25), Wave (+15/−12) | 35 |
| 2 — Momentum | RSI divergence (18), Stoch divergence (12) | 30 |
| 3 — Price location | Pivot S/R (10–18 by touches), Dynamic S/R (6) | 24 |
| 4 — Entry trigger | Candlestick (4–15), EMA5 PCO/NCO (10), Fibonacci (10) | 35 |
| 5 — Confirmation | Volume (5–10), BB extreme (6), Body (4–8), RSI extreme (4), ADX (±6) | 34 |

Gate: **≥ 2 positive signals must fire** or score = 0.
Grades: HIGH ≥ 65 · MODERATE ≥ 45 · LOW < 45.

### Hit rate methodology

```
Signal fires at bar i (score ≥ 45)
Look forward N bars: Weekly=5 days, Monthly=4 weeks, Yearly=3 months
Correct if: BULL → price moves ≥ +1% · BEAR → price moves ≤ −1%
Hit rate = correct / signals_with_known_outcome × 100
```

Baseline (random) for ≥1% threshold: ~35–40%. HIGH-grade signals targeting > 50%.

### Config changes

| Setting | Old | New |
|---------|-----|-----|
| Major level threshold | ≥ 2 touches | ≥ 3 touches |
| `SIGNAL_THRESHOLD` | 50 | 45 |
| HIGH grade | ≥ 70 | ≥ 65 |
| MODERATE grade | ≥ 50 | ≥ 45 |
| Level lookback | 250 (all TFs) | Daily 250, Weekly 78, Monthly 48 |

---

## Known Limitations

- **Survivorship bias**: universe is today's large caps; delisted stocks not included.
- **Multiple setups tested simultaneously**: some will look good by chance. Treat positive results as candidates requiring out-of-sample confirmation and later paper trading.
- **Mechanical proxies**: "major level", "at bottom", "ranging" are coded approximations of what the course teaches visually.
- **NA/JUDGMENT rows**: the backtest scores a reduced version of each checklist (chart pattern rows, BKT/BKP rows all excluded from scoring).
- **Daily bars only**: intraday stop vs target order inside one bar is unknown.
- **Short trades**: simulated on daily cash prices (not futures). No financing or roll costs.
- **Data quality**: unadjusted corporate actions may appear as outliers; the sanity check warns but does not fix.
- **tideAt performance**: rebuilds weekly candles from scratch each call; acceptable for single-bar evaluation, potentially slow for large backtests. Consider caching if needed.
