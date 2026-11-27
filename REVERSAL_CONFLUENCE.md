# REVERSAL_CONFLUENCE.md — Reversal Confluence Scoring System

Complete reference for `analysis/reversal-confluence.js` and `report-server.js`.

---

## What It Is

A scoring engine (0–100) that evaluates the probability of a **trend reversal** at any bar.
Runs independently for both bullish and bearish directions. Surfaces setups in a web
dashboard at `http://localhost:3000`.

Based on the **SMM Decision Sheet** (Avadhut Sathe Trading Academy) + standard technical
confluence principles (S/R, divergence, momentum, volume).

---

## Timeframe Rule (critical)

Analyze one timeframe **below** your holding period — never the same timeframe.

| Trade horizon | Candles analyzed | Outcome window |
|---------------|-----------------|----------------|
| Weekly trade  | Daily candles   | 5 trading days |
| Monthly trade | Weekly candles  | 4 weeks        |
| Yearly trade  | Monthly candles | 3 months       |

Tide (higher TF trend) is computed one level **above** the analyzed TF:
- Weekly trade (daily candles) → Tide from weekly candles
- Monthly trade (weekly candles) → Tide from monthly candles

---

## Signal Weightage

Weights sized so a perfect 7-signal setup scores ~95-100 naturally.
Cap at 100 is a safety net, not the norm.

### Tier 1 — Trend Context (SMM Steps 1 & 2)

| Signal | Condition | Points |
|--------|-----------|--------|
| **Tide** (higher TF EMA stack) | Agrees with signal direction | **+20** |
| | Opposes signal direction | **−25** |
| | Sideways / unknown | 0 |
| **Wave** (RSI on current TF) | RSI > 50 AND rising vs 3 bars ago (bull) | **+15** |
| | RSI < 50 AND falling vs 3 bars ago (bear) | **+15** |
| | Opposing direction | **−12** |

> SMM rule: if **both** Tide AND Wave oppose → score collapses (−37 combined kills all signals)

### Tier 2 — Momentum Divergence (supporting evidence)

| Signal | Condition | Points |
|--------|-----------|--------|
| **RSI Divergence** | Price lower low + RSI higher low (bull) | **18** |
| | Price higher high + RSI lower high (bear) | **18** |
| **Stoch Divergence** | Same logic on Stochastic %K | **12** |

Quality filter (both signals): price must move ≥ 1%, oscillator must disagree ≥ 5 pts,
pivots must be ≥ 8 bars apart. Prevents firing on noise.

### Tier 3 — Price Location (anchor)

| Signal | Condition | Points |
|--------|-----------|--------|
| **Pivot S/R** | 2 touches at level | **10** |
| | 3 touches | **13** |
| | 4 touches | **15** |
| | 5 touches | **17** |
| | 6+ touches | **18** |
| **Dynamic S/R** | Price within 1% of BB lower/upper band or EMA50 | **6** |

Proximity threshold: price must be within `SWING_AT_LEVEL_PCT` (1%) of the level.

TF-aware lookback window for pivot detection:
| Candle TF | Lookback bars | Approx history |
|-----------|--------------|----------------|
| Daily     | 250 bars     | ~1 year        |
| Weekly    | 78 bars      | ~1.5 years     |
| Monthly   | 48 bars      | ~4 years       |

Major level = 3+ touches OR structural extreme (highest high / lowest low of window).

### Tier 4 — Entry Trigger

| Signal | Condition | Points |
|--------|-----------|--------|
| **Candlestick** | Morning star / Three white soldiers | **15** |
| | Bullish / Bearish engulfing | **12** |
| | Piercing / Hammer / Shooting star / Hanging man | **8** |
| | Plain bullish / bearish | **4** |
| **EMA5 PCO** | EMA5 crossed above EMA13 or EMA26 in last 3 bars → bull | **10** |
| **EMA5 NCO** | EMA5 crossed below EMA13 or EMA26 in last 3 bars → bear | **10** |
| **Fibonacci ≥ 61.8%** | Deep retracement of last swing leg | **10** |

EMA5 PCO/NCO is the SMM "5 EMA PCO with 13 or 26 EMA in last 3 periods" signal.
It measures EMA5 vs EMA13/26 crossover — NOT price vs EMA5.

### Tier 5 — Confirmation

| Signal | Condition | Points |
|--------|-----------|--------|
| **Volume spike** | 1.5–2.0× 20-bar avg | **5** |
| | 2.0–2.5× avg | **8** |
| | 2.5×+ avg | **10** |
| **BB position extreme** | Price in bottom 15% of BB channel | **6** (bull) |
| | Price in top 15% of BB channel | **6** (bear) |
| **Candle body size** | 0.6–1.0× ATR14 | **4** |
| | 1.0×+ ATR14 | **8** |
| **RSI extreme** | RSI < 30 | **4** (bull) |
| | RSI > 70 | **4** (bear) |
| **ADX** | < 20 (weak trend → reversal easier) | **+6** |
| | > 30 (strong trend → reversal harder) | **−6** |

---

## Gate Rule

Score returns **0** if fewer than **2 positive signals** fire.
Penalties (ADX, opposing Wave, opposing Tide) count as fired but do NOT count toward the
positive-signal minimum.

---

## Grade Thresholds

| Grade | Score | Meaning |
|-------|-------|---------|
| **HIGH** | ≥ 65 | Trade-ready — strong multi-signal confluence |
| **MODERATE** | ≥ 45 | Worth watching — fewer signals |
| **LOW** | < 45 | Weak — do not act |

Backtest table shows signals with score ≥ 45 (`SIGNAL_THRESHOLD` in `report-server.js`).

---

## Scenario Reference

| Setup (signals fired) | Score | Grade |
|-----------------------|-------|-------|
| Tide+Wave+SR_4T+RSIDiv+Engulfing+Vol_2x+EMA5 | 20+15+15+18+12+8+10 = **98** | HIGH |
| Tide+Wave+SR_3T+Hammer+Vol_1.5x | 20+15+13+8+5 = **61** | MODERATE |
| Wave+SR_4T+RSIDiv+Engulfing+Vol+EMA5 (no Tide info) | 15+15+18+12+8+10 = **78** | HIGH |
| Tide opposes, all else very strong | −25+15+15+18+12+8+10 = **53** | MODERATE |
| Both Tide and Wave oppose | −25−12+15+18+12+8+10 = **26** | LOW |

---

## R:R Calculation (SMM Step 13)

```
Entry  = candles[i].close (market order approximation)
SL     = candles[i].low  (bull) / candles[i].high (bear)
Target = nearest major pivot resistance above (bull) / major support below (bear)
         Falls back to nearest dynamic S/R if no major pivot available

R:R    = (Target − Entry) / (Entry − SL)   [bull]
         (Entry − Target) / (SL − Entry)   [bear]
```

SMM requires R:R ≥ 3 to take a trade. The dashboard shows:
- 🟢 R:R ≥ 3.0 — tradeable
- 🟡 R:R 2.0–2.9 — below threshold, marginal ⚠
- 🔴 R:R < 2.0 — avoid ⚠

---

## Hit Rate Calculation

```
Signal fires at bar i (score ≥ 45)
Entry price  = candles[i].close
Direction    = BULL if bull score ≥ bear score, else BEAR

Look forward N bars:
  Weekly  → fwdBars = 5  (5 trading days)
  Monthly → fwdBars = 4  (4 weeks)
  Yearly  → fwdBars = 3  (3 months)

Exit price = candles[i + fwdBars].close
% move     = (Exit − Entry) / Entry × 100

Correct if:
  BULL prediction → % move ≥ +1%
  BEAR prediction → % move ≤ −1%

Hit rate = correct signals / signals with known outcome × 100
```

Signals where the forward bar doesn't exist yet are excluded from the denominator
(shown as `—` in the outcome column — these are the most recent signals).

The 1% threshold (`OUTCOME_PCT`) filters out noise — a flat market isn't a "correct" call.

---

## Trend Display (not scored)

The TREND column shows the EMA stack at the signal bar — for context only, not part of scoring:
- **UP** → EMA5 > EMA13 > EMA26 > EMA50
- **DOWN** → EMA5 < EMA13 < EMA26 < EMA50
- **SIDE** → mixed

---

## Stock Universe (NIFTY 50)

All 50 NIFTY constituents (Dec 2025) are available in the sidebar.
Grouped by sector: Financial Services, IT, Energy & Power, Automobile, Pharma & Health,
Consumer, Metals & Cement, Capital Goods, Diversified.

Symbols with limited data history:
- `ETERNAL` — Zomato renamed in 2025; older data filed under `ZOMATO`
- `TMPV` — Tata Motors PV demerger; very limited history
- `BSE` — Added to NIFTY 50 recently
- `JIOFIN` — Listed 2023

Indices also tracked: NIFTY, BANKNIFTY, FINNIFTY, NIFTYIT.

---

## Running the Dashboard

```bash
# Sync data first
node sync-daily.js --symbols NIFTY,RELIANCE,HDFCBANK   # or any NIFTY 50 symbol

# Start server
npm run reports       # → http://localhost:3000

# Pages
#   /            → Live Scan (card grid of DEFAULT_SYMBOLS)
#   /backtest?symbol=NIFTY&tf=weekly   → Backtest
#   /backtest?symbol=NIFTY&tf=monthly  → Monthly trade view
#   /backtest?symbol=NIFTY&tf=yearly   → Yearly trade view
#   /sync?symbol=RELIANCE              → Sync UI
```

---

## Key Files

| File | Purpose |
|------|---------|
| `analysis/reversal-confluence.js` | Core scoring engine — 14 signals, all logic here |
| `analysis/divergence.js` | RSI + Stoch divergence detection with quality filters |
| `analysis/swings.js` | Pivot detection, S/R level clustering, `trendAt`, `levelsAt` |
| `analysis/fibonacci.js` | Fibonacci retracement of last swing leg |
| `analysis/candles.js` | 15 candlestick pattern detectors |
| `analysis/features.js` | `buildFeatures()` — computes all indicator series in one pass |
| `report-server.js` | Express server, backtest loop, `buildTideGetter()`, HTML UI |
| `data/daily-candles.js` | SQLite candle store — `get()`, `toWeekly()`, `toMonthly()` |
| `data/cm-bhavcopy.js` | NSE CM Bhavcopy downloader (free, no API key) |
| `sync-daily.js` | CLI: incremental daily sync |
