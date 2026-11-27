/**
 * @file scan-reversal.js
 * @description Runs reversal confluence analysis for given symbols and writes
 *              a self-contained HTML report you can open in any browser.
 *
 * Usage:
 *   node scan-reversal.js
 *   node scan-reversal.js --symbols NIFTY,RELIANCE,HDFCBANK,ASIANPAINT
 *   node scan-reversal.js --symbols RELIANCE --date 2024-06-01
 *   node scan-reversal.js --symbols RELIANCE --lookback 30   (last 30 trading days)
 *   node scan-reversal.js --out my-report.html
 */

'use strict';

require('dotenv').config();
const fs   = require('fs');
const path = require('path');

const { get }                 = require('./data/daily-candles');
const { buildFeatures }       = require('./analysis/features');
const { reversalConfluence }  = require('./analysis/reversal-confluence');
const { TF_CONFIG, buildTideGetter } = require('./analysis/reversal-runner');

// ── Args ──────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function getArg(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : null;
}

const symbolsArg = getArg('--symbols') || 'NIFTY,RELIANCE,HDFCBANK,ASIANPAINT';
const symbols    = symbolsArg.split(',').map(s => s.trim().toUpperCase());
const dateArg    = getArg('--date')   || null;
const lookback   = parseInt(getArg('--lookback') || '1', 10);
const outFile    = getArg('--out')    || path.join(__dirname, 'reversal-report.html');

// ── Analysis ──────────────────────────────────────────────────────────────────

function analyse(symbol) {
  // Fetch enough history for indicators (need ~200 bars warm-up + lookback)
  const toDate   = dateArg || new Date().toISOString().slice(0, 10);
  const fromDate = (() => {
    const d = new Date(toDate + 'T00:00:00Z');
    d.setFullYear(d.getFullYear() - 3);
    return d.toISOString().slice(0, 10);
  })();

  const candles = get(symbol, fromDate, toDate);
  if (candles.length < 50) return null;

  const features = buildFeatures(candles);
  const getTide  = buildTideGetter(candles, TF_CONFIG.weekly);  // weekly trade Tide
  const cfg      = TF_CONFIG.weekly;

  // Evaluate the last `lookback` bars
  const results = [];
  for (let offset = lookback - 1; offset >= 0; offset--) {
    const i = candles.length - 1 - offset;
    if (i < 1) continue;
    const tideTrend = getTide(candles[i]);
    const conf = reversalConfluence(candles, features, i, { tideTrend, levelLookback: cfg.levelLookback });
    results.push({
      date:  candles[i].date,
      close: candles[i].close,
      tide:  tideTrend,
      bull:  conf.bullish,
      bear:  conf.bearish,
    });
  }

  return { symbol, results };
}

// ── HTML builder ──────────────────────────────────────────────────────────────

function gradeColor(grade) {
  if (grade === 'HIGH')     return '#16a34a';
  if (grade === 'MODERATE') return '#d97706';
  return '#6b7280';
}

function scoreBar(score) {
  const color = score >= 60 ? '#16a34a' : score >= 40 ? '#d97706' : '#d1d5db';
  return `<div style="background:#e5e7eb;border-radius:4px;height:10px;width:100px;display:inline-block;vertical-align:middle;">
    <div style="background:${color};height:10px;border-radius:4px;width:${score}px;"></div>
  </div> <span style="font-size:12px;color:#374151;">${score}</span>`;
}

function signalRows(signals) {
  return signals.map(s => {
    const icon   = s.fired ? '✓' : '✗';
    const color  = s.fired ? '#15803d' : '#9ca3af';
    const pts    = s.fired ? `+${s.points}` : '—';
    const detail = s.fired && s.detail ? `<span style="color:#6b7280;font-size:11px;margin-left:6px;">${s.detail}</span>` : '';
    return `<tr>
      <td style="padding:3px 8px;color:${color};font-weight:bold;">${icon}</td>
      <td style="padding:3px 8px;color:${color};">${s.label}${detail}</td>
      <td style="padding:3px 8px;color:${color};text-align:right;font-weight:bold;">${pts}</td>
    </tr>`;
  }).join('');
}

function buildHtml(allData, generatedAt) {
  const rows = allData.flatMap(({ symbol, results }) =>
    results.map(r => {
      const bullColor = gradeColor(r.bull.grade);
      const bearColor = gradeColor(r.bear.grade);
      const topBullSig = r.bull.signals.filter(s => s.fired).map(s => s.id).join(', ') || '—';
      const topBearSig = r.bear.signals.filter(s => s.fired).map(s => s.id).join(', ') || '—';

      return `
      <tr style="border-bottom:1px solid #e5e7eb;">
        <td style="padding:10px 12px;font-weight:600;">${symbol}</td>
        <td style="padding:10px 12px;color:#6b7280;">${r.date}</td>
        <td style="padding:10px 12px;text-align:right;">₹${r.close.toLocaleString('en-IN', {maximumFractionDigits:2})}</td>
        <td style="padding:10px 12px;">
          ${scoreBar(r.bull.score)}
          <span style="margin-left:6px;font-size:11px;font-weight:600;color:${bullColor};">${r.bull.grade}</span>
        </td>
        <td style="padding:10px 12px;">
          ${scoreBar(r.bear.score)}
          <span style="margin-left:6px;font-size:11px;font-weight:600;color:${bearColor};">${r.bear.grade}</span>
        </td>
      </tr>`;
    })
  ).join('');

  const details = allData.map(({ symbol, results }) => {
    const cards = results.map(r => {
      const latestDate = r.date;
      return `
      <div style="margin-bottom:20px;">
        <div style="font-size:13px;color:#6b7280;margin-bottom:8px;">${latestDate} · ₹${r.close.toLocaleString('en-IN',{maximumFractionDigits:2})}</div>
        <div style="display:flex;gap:24px;flex-wrap:wrap;">

          <div style="flex:1;min-width:280px;">
            <div style="font-weight:600;color:#15803d;margin-bottom:4px;">
              🔺 Bullish Reversal — ${r.bull.score}/100 (${r.bull.grade})
            </div>
            <table style="font-size:12px;border-collapse:collapse;width:100%;">
              ${signalRows(r.bull.signals)}
            </table>
          </div>

          <div style="flex:1;min-width:280px;">
            <div style="font-weight:600;color:#dc2626;margin-bottom:4px;">
              🔻 Bearish Reversal — ${r.bear.score}/100 (${r.bear.grade})
            </div>
            <table style="font-size:12px;border-collapse:collapse;width:100%;">
              ${signalRows(r.bear.signals)}
            </table>
          </div>

        </div>
      </div>`;
    }).join('');

    const maxBullScore = Math.max(...results.map(r => r.bull.score));
    const maxBearScore = Math.max(...results.map(r => r.bear.score));
    const badge = maxBullScore >= 60 ? '🟢 HIGH BULL' : maxBearScore >= 60 ? '🔴 HIGH BEAR' :
                  maxBullScore >= 40 ? '🟡 MOD BULL'  : maxBearScore >= 40 ? '🟡 MOD BEAR' : '⚪ LOW';

    return `
    <details style="margin-bottom:16px;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
      <summary style="padding:12px 16px;cursor:pointer;background:#f9fafb;font-weight:600;font-size:15px;list-style:none;display:flex;justify-content:space-between;">
        <span>${symbol}</span>
        <span style="font-size:12px;">${badge}</span>
      </summary>
      <div style="padding:16px;">
        ${cards}
      </div>
    </details>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Drishti — Reversal Confluence Report</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
         background:#f3f4f6; margin:0; padding:24px; color:#111827; }
  h1   { font-size:22px; font-weight:700; margin:0 0 4px; }
  .sub { font-size:13px; color:#6b7280; margin-bottom:24px; }
  .card { background:#fff; border-radius:10px; box-shadow:0 1px 3px rgba(0,0,0,.1);
          padding:20px; margin-bottom:20px; }
  h2   { font-size:16px; font-weight:600; margin:0 0 14px; border-bottom:1px solid #e5e7eb; padding-bottom:8px; }
  table.summary { width:100%; border-collapse:collapse; }
  table.summary th { text-align:left; padding:8px 12px; font-size:12px;
                     font-weight:600; color:#6b7280; text-transform:uppercase;
                     border-bottom:2px solid #e5e7eb; }
  .legend { display:flex; gap:16px; font-size:12px; color:#6b7280; margin-top:8px; }
  .dot { width:10px;height:10px;border-radius:50%;display:inline-block;margin-right:4px; }
  details > summary::-webkit-details-marker { display:none; }
  details[open] > summary { border-bottom:1px solid #e5e7eb; }
</style>
</head>
<body>

<h1>Drishti — Reversal Confluence Report</h1>
<div class="sub">Generated: ${generatedAt} · Symbols: ${symbols.join(', ')}</div>

<div class="card">
  <h2>Summary</h2>
  <table class="summary">
    <thead>
      <tr>
        <th>Symbol</th><th>Date</th><th style="text-align:right;">Close</th>
        <th>Bullish Score</th><th>Bearish Score</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="legend">
    <span><span class="dot" style="background:#16a34a;"></span>HIGH ≥60</span>
    <span><span class="dot" style="background:#d97706;"></span>MODERATE 40–59</span>
    <span><span class="dot" style="background:#d1d5db;"></span>LOW &lt;40</span>
  </div>
</div>

<div class="card">
  <h2>Signal Breakdown</h2>
  ${details}
</div>

</body>
</html>`;
}

// ── Main ──────────────────────────────────────────────────────────────────────

(async () => {
  console.log(`\nDrishti Reversal Confluence Scan`);
  console.log(`  Symbols  : ${symbols.join(', ')}`);
  console.log(`  Lookback : ${lookback} bar(s)\n`);

  const allData = [];

  for (const sym of symbols) {
    process.stdout.write(`  Analysing ${sym}...`);
    const result = analyse(sym);
    if (!result) {
      console.log(' skipped (no data)');
      continue;
    }
    allData.push(result);
    const last = result.results[result.results.length - 1];
    console.log(` bull=${last.bull.score}(${last.bull.grade}) bear=${last.bear.score}(${last.bear.grade})`);
  }

  if (!allData.length) {
    console.log('\nNo data — run npm run daily:sync first.\n');
    process.exit(1);
  }

  const generatedAt = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
  const html = buildHtml(allData, generatedAt);
  fs.writeFileSync(outFile, html, 'utf8');

  console.log(`\nReport written → ${outFile}`);
  console.log('Open it in your browser.\n');
})();
