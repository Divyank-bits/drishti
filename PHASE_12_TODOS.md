# Phase 12 — NIFTY Opening Range Breakout (ORB): Task List

Intraday strategy on NIFTY 50 **spot 1-minute** candles. Three independent setups, at most one
trade per setup per day, no target, stop = opposite OR boundary on a candle close, square-off 15:29.

## Rules fixed with the user (2026-12-10)

| # | Decision |
|---|----------|
| 1 | Entries **and** candle-close stops fill at the **next candle's open**. Time cutoffs apply to that fill time. |
| 2 | OR windows (candle-open labels): A `09:15–10:14` (breakouts from 10:15), B `09:15–09:44` (from 09:45), C `09:15–09:19` (from 09:20). |
| 3 | Setup B has `entryCutoff` (maxEntryTime) **14:00**, configurable, in addition to the 60-min retest window from T0. |
| 4 | Setup B: an opposite-boundary close before the retest, or an expired 60-min window, ends B for the day (`DONE_FOR_DAY`). No restart. |
| 5 | P&L in **index points**, gross and net of a configurable round-trip cost (`ORB_COST_POINTS`, default 8), plus **R** (net pts / risk from entry to the stop level). |
| 6 | A, B, C reported **separately** plus **combined**. |
| 7 | Data: CSV import + Upstox history (free). Dhan paid Data API not used. |

Implementation choices (not in the spec, made here — revisit if wrong):
- Range_Pct uses the 09:15 candle's open as Day_Open_Price.
- "Within 60 min of T0" = fill time ≤ breakout candle time + 60 min (inclusive).
- A day trades only if ≥ 90% of OR minutes exist (`ORB_MIN_OR_COVERAGE`) and data runs to ≥ 15:20
  (`ORB_MIN_SESSION_END`; drops special Saturday / Muhurat sessions).
- EOD exit = open of the 15:29 candle. A stop signalled on the 15:28 close fills there too, labelled STOP.
- A fill beyond the stop level (risk ≤ 0) skips the trade (`ENTRY_BEYOND_STOP`).

## Step 1 — data + engine ✅ (awaiting user confirmation)

- [x] `intraday_candles` table (`data/intraday-candles.js`), IST open-labelled `YYYY-MM-DD HH:MM`, session 09:15–15:29
- [x] CSV importer — flexible headers, day-first dates, UTC offsets, auto-fixes close-labelled files (first candle 09:16)
- [x] Upstox v3 history (`data/upstox-history.js`) — no auth needed, 1m from 2022-01, one request per month
- [x] `sync-intraday.js` CLI (`--upstox`, `--csv`, `--coverage`)
- [x] Setup state machines A/B/C (`strategies/orb/orb-setups.js`), invalid transitions throw
- [x] Backtester + report (`backtest/orb-backtester.js`, `backtest/orb-report.js`), `orb-backtest.js` CLI
- [x] `tests/test-phase12.js` — 92 tests (Step 1)
- [x] First full run: 2022-01-03 → 2026-12-09, 1,221 days, 1,410 trades; every trade re-verified against raw candles

## Step 2 — API + frontend ✅ (awaiting user confirmation)

- [x] `api/orb-routes.js` mounted in `report-server.js` at `/api/orb`:
  `meta`, `results` (cost, setups, directions, from/to, weekdays → summaries, breakdowns, equity, trades, day rows),
  `day` (1m candles + every setup's record and trade). Backtest cached at zero cost per data version;
  cost and filters applied per request (~0.1 s). Bad input → 400, unknown day/symbol → 404.
- [x] `/web`: Vite 8 + React 19 + TypeScript 7, Lightweight Charts 5, TanStack Table 8 / Query 5
  - live filters: cost presets 0/4/8 + custom, setup, direction, date range, weekday
  - summary (per setup + combined, Wilson CI), equity curves, breakdowns, day-outcome counts
  - trades table (sort, paginate) → click opens day replay
  - day replay: OR box, OR high/low lines (SL side marked), BO/PB, signal candle, next-open fill, SL segment,
    SL-close candle, exit; plain-language reason on no-trade days; ←/→ keys step days
- [x] Reusable chart layer in `web/src/charts/` has no ORB knowledge
- [x] `report-server.js` port configurable via `REPORT_PORT` (index.js instances hold 3000/3001/3003 locally)
- [x] `tests/test-phase12.js` section 7 — API result building and validation (110 tests total)
- [x] Verified in the browser: numbers match the CLI for cost 4/6/8 and filter combinations

## Step 3 — exit-rule / filter study (`orb-optimize.js`) ✅

Guardrails: IS 2022-01-03 → 2024-12-31, OOS 2025-01-01 → 2026-12-09 (+ 2026 alone), cost 4 pts.
A tweak that improves IS profit factor but lowers OOS profit factor is rejected. "Best exit" for the
pruned portfolio is chosen on IS only. Simulator change: optional `exitRule` hook in
`simulateDay` (no effect when absent — baseline verified identical).

Result at cost 4 (combined A+B+C, PF IS → OOS; baseline 1.20 → 1.10, 2026 net −103):
- PASS: **1b giveback 50% after +50 pts** — 1.27 → 1.16, OOS max DD 2,496 → 1,802, 2026 net +1,693.
  Per setup it only helps A (1.15 → 1.32 IS, 1.09 → 1.35 OOS); it weakens B and C out-of-sample.
- WORSE / REJECT: giveback after +0.75R, breakeven (+0.75R rejected, +1.0R worse), targets 1R/1.5R/2R,
  5m EMA9 trail, daily EMA20 trend filter (OOS PF 0.97).
- Pruned portfolio (A long, B 0.25–0.5%, C ≤ 0.25%): OOS PF 1.23 but chosen from full-period data, so
  not a clean OOS test; B's range cut fails OOS; it does not fix 2026 (net +163) without the 1b exit.
- Caveat: 1b's 50-pt activation is a smaller % move as NIFTY rose (~0.29% at 17k → ~0.19% at 26k).

## Forward-test config (locked 2026-12-11, `ORB_FORWARD_VERSION = 'fwd-2026-12-11'`)

- A: giveback 50% once peak close profit ≥ **0.20% of entry** (`activatePct`, scales with NIFTY level)
- B, C: baseline exit (OR stop on close / 15:29)
- Reference run at cost 4 (not a selection step): A PF IS 1.15 → 1.31, OOS 1.09 → 1.41;
  all setups IS 1.20 → 1.25, OOS 1.10 → 1.20, 2026 net −103 → +1,254.

## Step 4 — live paper runner (Upstox feed) ✅ built, awaiting first live session

- Feed: `data/sources/upstox-source.js` — direct WebSocket + protobuf, `UPSTOX_ANALYTICS_TOKEN`,
  reconnect with backoff (re-authorize each time). Ticks outside 09:15:00–15:29:59 IST ignored.
- Same code path as the backtest: `OrbPosition` (shared trade management) + `OrbLiveEngine`.
  Verified: all 1,410 trades on 1,218 stored days identical through ticks → bars → engine → DB.
- Fill = first tick of the next minute (= that bar's open). Recovery on gap / restart / reconnect:
  backfill from the same-day REST endpoint and replay the day; the event journal is idempotent.
- Breakers log-only; Telegram send-only; daily reconcile vs Upstox official candles at 15:40.
- `live_candles` is a separate table from `intraday_candles` (official) so syncs never overwrite either.
- To verify on the first live day: tick rate, I1 candle semantics, REST intraday latency
  (`npm run orb:smoke`), then the 15:40 reconcile.
- holidays.json has no 2026 dates: on a holiday the runner connects and sees no session ticks.

## Later (not in Step 1 or 2)

- Live: Upstox WebSocket 1m feed → same setup machines; executor adapters for Upstox / Zerodha Kite
  behind `execution/order-executor.js`. Needs the user's Upstox key in `.env` (not yet added).
- India VIX intraday/daily for a VIX breakdown; expiry-day breakdown (weekly expiry moved Thu → Tue in Sep 2025).
- Pre-2022 history via CSV (Kaggle) to extend the sample.
- Option-premium P&L needs intraday option prices — not available; results are spot/futures-equivalent points.
