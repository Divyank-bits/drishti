/**
 * @file orb-report.js
 * @description Phase 12: ORB backtest statistics (index points and R), breakdowns by
 *              direction / year / weekday / opening-range size, day-outcome counts,
 *              and a console report.
 */

'use strict';

const { wilsonCI } = require('./trade-stats');

const round2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? x : Math.round(x * 100) / 100);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Summary statistics for a list of trades (ordered by entry time).
 * A win is a trade with net points > 0.
 */
function summarize(trades) {
  const n = trades.length;
  const base = { trades: n };
  if (n === 0) return { ...base, wins: 0, winRate: null };

  const sorted = [...trades].sort((a, b) => (a.entryTs < b.entryTs ? -1 : 1));
  let wins = 0, grossPts = 0, netPts = 0, sumR = 0, winPts = 0, lossPts = 0, losses = 0;
  let equity = 0, peak = 0, maxDD = 0, streak = 0, maxStreak = 0;
  const exitMix = {};

  for (const t of sorted) {
    grossPts += t.grossPts;
    netPts   += t.netPts;
    sumR     += t.r;
    if (t.netPts > 0) { wins++; winPts += t.netPts; streak = 0; }
    else { losses++; lossPts += t.netPts; streak++; maxStreak = Math.max(maxStreak, streak); }
    equity += t.netPts;
    peak    = Math.max(peak, equity);
    maxDD   = Math.max(maxDD, peak - equity);
    exitMix[t.exitReason] = (exitMix[t.exitReason] || 0) + 1;
  }

  const ci = wilsonCI(wins, n);
  return {
    ...base,
    wins,
    winRate:        wins / n,
    winRateCI:      ci && { lower: round2(ci.lower), upper: round2(ci.upper) },
    grossPts:       round2(grossPts),
    netPts:         round2(netPts),
    avgNetPts:      round2(netPts / n),
    avgWinPts:      wins ? round2(winPts / wins) : null,
    avgLossPts:     losses ? round2(lossPts / losses) : null,
    profitFactor:   lossPts < 0 ? round2(winPts / -lossPts) : null,
    expectancyR:    round2(sumR / n),
    maxDrawdownPts: round2(maxDD),
    maxConsecLosses: maxStreak,
    exitMix,
  };
}

function groupBy(trades, keyFn) {
  const groups = {};
  for (const t of trades) {
    const k = keyFn(t);
    (groups[k] = groups[k] || []).push(t);
  }
  return Object.fromEntries(Object.keys(groups).sort().map((k) => [k, summarize(groups[k])]));
}

function rangeBucket(pct) {
  if (pct === null || pct === undefined) return 'n/a';
  if (pct <= 0.25) return '0.00–0.25%';
  if (pct <= 0.50) return '0.25–0.50%';
  if (pct <= 0.75) return '0.50–0.75%';
  if (pct <= 1.00) return '0.75–1.00%';
  return '> 1.00%';
}

/**
 * Re-prices trades for a round-trip cost (backtests are cost-independent apart from net / R).
 * @param {Array} trades — trades carrying grossPts and riskPts
 * @param {number} costPoints
 */
function applyCost(trades, costPoints) {
  return trades.map((t) => {
    const netPts = round2(t.grossPts - costPoints);
    return { ...t, netPts, r: round2(netPts / t.riskPts) };
  });
}

/**
 * Cumulative net points by trading date: [{ time: 'YYYY-MM-DD', value }], one point per
 * date with at least one trade (trades from several setups on a day are summed).
 */
function equityCurve(trades) {
  const byDate = new Map();
  for (const t of trades) byDate.set(t.date, (byDate.get(t.date) || 0) + t.netPts);
  let equity = 0;
  return [...byDate.keys()].sort().map((date) => {
    equity += byDate.get(date);
    return { time: date, value: round2(equity) };
  });
}

/** Counts of day outcomes for one setup: { SIGNALLED: n, 'FILTERED:RANGE_TOO_SMALL': n, … }. */
function dayOutcomes(days) {
  const out = {};
  for (const d of days) {
    const k = d.skipped ? `SKIPPED:${d.skipped}` : d.reason ? `${d.state}:${d.reason}` : d.state;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

const weekdayOf = (date) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];

/** Direction / year / weekday / opening-range-size breakdowns of a trade list. */
function breakdowns(trades) {
  return {
    byDirection: groupBy(trades, (x) => x.direction),
    byYear:      groupBy(trades, (x) => x.date.slice(0, 4)),
    byWeekday:   groupBy(trades, (x) => weekdayOf(x.date)),
    byRange:     groupBy(trades, (x) => rangeBucket(x.rangePct)),
  };
}

/**
 * Full report object for a backtest result.
 * @param {{ days:Array, trades:Array }} result
 * @param {string[]} setups
 */
function buildReport({ days, trades }, setups) {
  const per = {};
  for (const id of setups) {
    const t = trades.filter((x) => x.setup === id);
    per[id] = {
      summary:     summarize(t),
      ...breakdowns(t),
      dayOutcomes: dayOutcomes(days.filter((d) => d.setup === id)),
    };
  }
  const dates = [...new Set(days.map((d) => d.date))].sort();
  return {
    period:   dates.length ? { from: dates[0], to: dates[dates.length - 1], tradingDays: dates.length } : null,
    setups:   per,
    combined: { summary: summarize(trades), byYear: groupBy(trades, (x) => x.date.slice(0, 4)) },
  };
}

// ── Console output ─────────────────────────────────────────────────────────

const fmt = (v, d = 1) => (v === null || v === undefined ? '—' : Number(v).toFixed(d));
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);

function summaryLine(label, s) {
  if (!s.trades) return `  ${label.padEnd(14)} ${'0'.padStart(6)}`;
  return `  ${label.padEnd(14)} ${String(s.trades).padStart(6)} ${pct(s.winRate).padStart(7)} ` +
         `${fmt(s.netPts).padStart(10)} ${fmt(s.avgNetPts).padStart(8)} ${fmt(s.avgWinPts).padStart(8)} ` +
         `${fmt(s.avgLossPts).padStart(8)} ${fmt(s.profitFactor, 2).padStart(6)} ${fmt(s.expectancyR, 2).padStart(7)} ` +
         `${fmt(s.maxDrawdownPts).padStart(8)}`;
}

const HEADER = `  ${''.padEnd(14)} ${'Trades'.padStart(6)} ${'Win%'.padStart(7)} ${'NetPts'.padStart(10)} ` +
               `${'Avg'.padStart(8)} ${'AvgWin'.padStart(8)} ${'AvgLoss'.padStart(8)} ${'PF'.padStart(6)} ` +
               `${'Exp R'.padStart(7)} ${'MaxDD'.padStart(8)}`;

function printTable(title, groups) {
  console.log(`\n  ${title}`);
  console.log(HEADER);
  for (const [k, s] of Object.entries(groups)) console.log(summaryLine(k, s));
}

/**
 * Prints the report to stdout.
 * @param {object} report — from buildReport
 * @param {{ costPoints:number }} meta
 */
function printReport(report, { costPoints }) {
  const line = '═'.repeat(96);
  console.log(`\n${line}`);
  console.log('  NIFTY Opening Range Breakout — backtest (1m spot, points; fills at next candle open)');
  if (report.period) {
    console.log(`  Period: ${report.period.from} → ${report.period.to}  (${report.period.tradingDays} trading days)` +
                `   Cost: ${costPoints} pts round trip`);
  }
  console.log(line);

  printTable('Summary by setup (net of cost)', {
    ...Object.fromEntries(Object.entries(report.setups).map(([id, r]) => [`Setup ${id}`, r.summary])),
    Combined: report.combined.summary,
  });

  for (const [id, r] of Object.entries(report.setups)) {
    console.log(`\n${'─'.repeat(96)}\n  SETUP ${id}`);
    const s = r.summary;
    if (s.trades) {
      console.log(`  Gross ${fmt(s.grossPts)} pts → net ${fmt(s.netPts)} pts | win-rate 95% CI ` +
                  `${pct(s.winRateCI.lower)}–${pct(s.winRateCI.upper)} | max consecutive losses ${s.maxConsecLosses}` +
                  ` | exits ${Object.entries(s.exitMix).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
    console.log(`  Day outcomes: ${Object.entries(r.dayOutcomes).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    if (!s.trades) continue;
    printTable('By direction', r.byDirection);
    printTable('By year', r.byYear);
    printTable('By weekday', r.byWeekday);
    printTable('By opening-range size', r.byRange);
  }

  console.log(`\n${'─'.repeat(96)}`);
  printTable('Combined by year', report.combined.byYear);
  console.log('\n  Win = net points > 0. Exp R = mean net points / initial risk (entry → OR stop level).');
  console.log('  Small groups (< 30 trades) are noise — read breakdowns as hints, not findings.\n');
}

module.exports = {
  summarize, breakdowns, buildReport, printReport, rangeBucket, dayOutcomes, applyCost, equityCurve,
};
