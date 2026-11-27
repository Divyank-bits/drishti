/**
 * @file report-server.js
 * @description Local web report server at http://localhost:3000
 *
 *   GET /                          — live reversal confluence scan
 *   GET /backtest?symbol=NIFTY     — weekly reversal backtest for a symbol
 *   GET /sync?symbol=BANKNIFTY     — sync data page (streams live log)
 *   GET /sync/run?symbol=BANKNIFTY — SSE endpoint used by sync page
 *
 * Usage:
 *   node report-server.js
 *   npm run reports
 */

'use strict';

require('dotenv').config();
const express     = require('express');
const { spawn }   = require('child_process');
const path        = require('path');

const { get, toWeekly, toMonthly, toYearly } = require('./data/daily-candles');
const { buildFeatures }       = require('./analysis/features');
const { reversalConfluence }  = require('./analysis/reversal-confluence');
const { trendAt }             = require('./analysis/swings');

// ── NIFTY 50 universe grouped by sector ──────────────────────────────────────
// Source: NSE NIFTY 50 constituents (Dec 2025)
// Note: ETERNAL=Zomato renamed 2025; TMPV=Tata Motors PV demerger; BSE/JIOFIN have limited history
const NIFTY50_SECTORS = {
  'Financial Services': [
    { sym: 'HDFCBANK',   name: 'HDFC Bank'       },
    { sym: 'ICICIBANK',  name: 'ICICI Bank'       },
    { sym: 'KOTAKBANK',  name: 'Kotak Bank'       },
    { sym: 'AXISBANK',   name: 'Axis Bank'        },
    { sym: 'SBIN',       name: 'State Bank'       },
    { sym: 'BAJFINANCE', name: 'Bajaj Finance'    },
    { sym: 'BAJAJFINSV', name: 'Bajaj Finserv'   },
    { sym: 'HDFCLIFE',   name: 'HDFC Life'        },
    { sym: 'SBILIFE',    name: 'SBI Life'         },
    { sym: 'SHRIRAMFIN', name: 'Shriram Finance'  },
    { sym: 'JIOFIN',     name: 'Jio Financial'   },
  ],
  'Information Technology': [
    { sym: 'TCS',        name: 'TCS'              },
    { sym: 'INFY',       name: 'Infosys'          },
    { sym: 'HCLTECH',    name: 'HCL Tech'         },
    { sym: 'TECHM',      name: 'Tech Mahindra'    },
  ],
  'Energy & Power': [
    { sym: 'RELIANCE',   name: 'Reliance'         },
    { sym: 'ONGC',       name: 'ONGC'             },
    { sym: 'NTPC',       name: 'NTPC'             },
    { sym: 'POWERGRID',  name: 'Power Grid'       },
    { sym: 'COALINDIA',  name: 'Coal India'       },
  ],
  'Automobile': [
    { sym: 'MARUTI',     name: 'Maruti Suzuki'    },
    { sym: 'M&M',        name: 'Mahindra & M'     },
    { sym: 'BAJAJ-AUTO', name: 'Bajaj Auto'       },
    { sym: 'EICHERMOT',  name: 'Eicher Motors'    },
    { sym: 'TMPV',       name: 'Tata Motors PV'   },
  ],
  'Pharma & Health': [
    { sym: 'SUNPHARMA',  name: 'Sun Pharma'       },
    { sym: 'DRREDDY',    name: "Dr Reddy's"        },
    { sym: 'CIPLA',      name: 'Cipla'            },
    { sym: 'APOLLOHOSP', name: 'Apollo Hospitals' },
    { sym: 'MAXHEALTH',  name: 'Max Healthcare'   },
  ],
  'Consumer': [
    { sym: 'HINDUNILVR', name: 'Hindustan Unilever' },
    { sym: 'ITC',        name: 'ITC'              },
    { sym: 'NESTLEIND',  name: 'Nestlé India'     },
    { sym: 'TATACONSUM', name: 'Tata Consumer'    },
    { sym: 'TITAN',      name: 'Titan'            },
    { sym: 'TRENT',      name: 'Trent'            },
  ],
  'Metals & Cement': [
    { sym: 'TATASTEEL',  name: 'Tata Steel'       },
    { sym: 'JSWSTEEL',   name: 'JSW Steel'        },
    { sym: 'HINDALCO',   name: 'Hindalco'         },
    { sym: 'ULTRACEMCO', name: 'UltraTech Cem'    },
    { sym: 'GRASIM',     name: 'Grasim'           },
  ],
  'Capital Goods': [
    { sym: 'LT',         name: 'Larsen & Toubro'  },
    { sym: 'BEL',        name: 'Bharat Electronics'},
    { sym: 'ADANIPORTS', name: 'Adani Ports'      },
  ],
  'Diversified': [
    { sym: 'BHARTIARTL', name: 'Bharti Airtel'    },
    { sym: 'INDIGO',     name: 'IndiGo'           },
    { sym: 'ADANIENT',   name: 'Adani Enterprises'},
    { sym: 'ASIANPAINT', name: 'Asian Paints'     },
    { sym: 'ETERNAL',    name: 'Eternal (Zomato)' },
    { sym: 'BSE',        name: 'BSE'              },
  ],
};

const NIFTY_INDICES = [
  { sym: 'NIFTY',    name: 'Nifty 50'   },
  { sym: 'BANKNIFTY',name: 'Bank Nifty' },
  { sym: 'FINNIFTY', name: 'Fin Nifty'  },
  { sym: 'NIFTYIT',  name: 'Nifty IT'   },
];

const ALL_NIFTY50 = Object.values(NIFTY50_SECTORS).flat();
const ALL_SYMBOLS  = [...NIFTY_INDICES.map(x => x.sym), ...ALL_NIFTY50.map(x => x.sym)];

// Default symbols shown on Live Scan (a representative cross-section)
const DEFAULT_SYMBOLS  = ['NIFTY', 'RELIANCE', 'HDFCBANK', 'ICICIBANK', 'TCS', 'INFY', 'AXISBANK', 'SBIN', 'SUNPHARMA', 'MARUTI'];
const SIGNAL_THRESHOLD = 45;   // minimum score to count as a detected signal (MODERATE>=45, HIGH>=65)
const OUTCOME_PCT      = 1.0;  // minimum % move to call it a confirmed reversal
const PORT             = 3000;

// Timeframe configs — rule: analyze one level BELOW your holding period
//   Weekly trade  → daily candles   (5 days forward)
//   Monthly trade → weekly candles  (4 weeks forward)
//   Yearly trade  → monthly candles (3 months forward)
// levelLookback: how many bars back to search for S/R levels
//   daily  candles: 250 bars ≈ 1 year   — fresh levels, not stale
//   weekly candles:  78 bars ≈ 1.5 yrs  — weekly pivots need more history
//   monthly candles: 48 bars ≈ 4 years  — monthly pivots are sparse, need 4yr window
const TF_CONFIG = {
  weekly:  { fn: d => d,    keyField: 'date',     label: 'Weekly trade',  candleLabel: 'Daily candles',   warmup: 50, fwdBars: 5,  fwdLabel: '5 days',   histYears: 3, levelLookback: 250 },
  monthly: { fn: toWeekly,  keyField: 'weekKey',  label: 'Monthly trade', candleLabel: 'Weekly candles',  warmup: 50, fwdBars: 4,  fwdLabel: '4 weeks',  histYears: 5, levelLookback: 78  },
  yearly:  { fn: toMonthly, keyField: 'monthKey', label: 'Yearly trade',  candleLabel: 'Monthly candles', warmup: 24, fwdBars: 3,  fwdLabel: '3 months', histYears: 7, levelLookback: 48  },
};

const app = express();

// ── Tide getter — higher TF trend for each candle (SMM Step 1) ───────────────
// Returns a function (candle) → 'UP'|'DOWN'|'SIDEWAYS'|null
function buildTideGetter(rawDaily, cfg) {
  // For weekly trade (daily candles)  → tide comes from weekly candles
  // For monthly trade (weekly candles) → tide comes from monthly candles
  // For yearly trade (monthly candles) → tide comes from yearly candles
  let hCandles;
  if (cfg.keyField === 'date')     hCandles = toWeekly(rawDaily).filter(c => !c.partial);
  else if (cfg.keyField === 'weekKey') hCandles = toMonthly(rawDaily).filter(c => !c.partial);
  else                             hCandles = toYearly(rawDaily).filter(c => !c.partial);

  if (hCandles.length < 10) return () => null;

  const hFeatures = buildFeatures(hCandles);

  // Build map: higherTF key string → trend
  const trendMap = new Map();
  for (let j = 0; j < hCandles.length; j++) {
    const hc  = hCandles[j];
    const key = hc.weekKey || hc.monthKey || hc.yearKey;
    trendMap.set(key, trendAt(hFeatures, j));
  }

  // Helpers to map lower-TF candle → higher-TF key
  function dateToIsoWeek(dateStr) {
    const d = new Date(dateStr + 'T00:00:00Z');
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const ys  = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const wk  = Math.ceil(((d - ys) / 86400000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
  }

  function weekKeyToMonthKey(wk) {
    const [yr, wn] = wk.split('-W').map(Number);
    const jan4   = new Date(Date.UTC(yr, 0, 4));
    const monday = new Date(jan4);
    monday.setUTCDate(jan4.getUTCDate() - (jan4.getUTCDay() || 7) + 1 + (wn - 1) * 7);
    return monday.toISOString().slice(0, 7);   // 'YYYY-MM'
  }

  return function getTide(candle) {
    let hKey;
    if (cfg.keyField === 'date')         hKey = dateToIsoWeek(candle.date);
    else if (cfg.keyField === 'weekKey') hKey = weekKeyToMonthKey(candle.weekKey);
    else                                 hKey = (candle.monthKey || '').slice(0, 4);

    if (!hKey) return null;
    // Find the most recent higher-TF trend confirmed before or at hKey
    let result = null;
    for (const [k, v] of trendMap) {
      if (k <= hKey) result = v; else break;
    }
    return result;
  };
}

// ── Sidebar HTML generator ────────────────────────────────────────────────────

function buildSidebar(currentSym, tf) {
  let html = `
    <div class="sb-search">
      <input type="text" id="sbSearch" placeholder="🔍 Search symbol…" oninput="filterSidebar(this.value)">
    </div>
    <div class="sb-sec">Indices</div>`;

  for (const { sym, name } of NIFTY_INDICES) {
    const active = sym === currentSym;
    html += `<a class="sb-item${active ? ' sb-active' : ''}" href="/backtest?symbol=${sym}&tf=${tf || 'weekly'}" data-sym="${sym}" data-name="${name.toLowerCase()}">
      <span class="sb-sym">${sym}</span><span class="sb-name">${name}</span>
    </a>`;
  }

  for (const [sector, stocks] of Object.entries(NIFTY50_SECTORS)) {
    html += `<div class="sb-sec sb-sector">${sector}</div>`;
    for (const { sym, name } of stocks) {
      const active = sym === currentSym;
      html += `<a class="sb-item${active ? ' sb-active' : ''}" href="/backtest?symbol=${sym}&tf=${tf || 'weekly'}" data-sym="${sym}" data-name="${name.toLowerCase()}">
        <span class="sb-sym">${sym}</span><span class="sb-name">${name}</span>
      </a>`;
    }
  }
  return html;
}

// ── Shared HTML shell ─────────────────────────────────────────────────────────

function shell(title, body, sidebar = null) {
  const hasSidebar = !!sidebar;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — Drishti</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
       background:#f1f5f9;color:#0f172a;min-height:100vh;display:flex;flex-direction:column;}
  /* ── Navbar ── */
  nav{background:#0f172a;padding:0 20px;display:flex;align-items:center;height:48px;
      flex-shrink:0;position:sticky;top:0;z-index:100;border-bottom:1px solid #1e293b;}
  nav a{color:#64748b;text-decoration:none;padding:0 14px;height:48px;display:flex;
        align-items:center;font-size:13px;font-weight:500;border-bottom:2px solid transparent;
        transition:color .15s;}
  nav a:hover{color:#cbd5e1;}
  nav a.active{color:#f8fafc;border-bottom-color:#3b82f6;}
  .brand{color:#f8fafc;font-weight:800;font-size:16px;margin-right:20px;letter-spacing:-.3px;}
  .nav-spacer{flex:1;}
  .nav-hint{color:#475569;font-size:11px;}
  /* ── App layout ── */
  .app-wrap{display:flex;flex:1;overflow:hidden;height:calc(100vh - 48px);}
  /* ── Sidebar ── */
  aside.sidebar{width:210px;background:#0f172a;border-right:1px solid #1e293b;
                overflow-y:auto;flex-shrink:0;display:flex;flex-direction:column;}
  .sb-search{padding:10px 10px 6px;}
  .sb-search input{width:100%;padding:6px 10px;background:#1e293b;border:1px solid #334155;
                   border-radius:6px;color:#e2e8f0;font-size:12px;outline:none;}
  .sb-search input::placeholder{color:#475569;}
  .sb-search input:focus{border-color:#3b82f6;}
  .sb-sec{padding:10px 12px 3px;font-size:9.5px;font-weight:700;color:#475569;
          text-transform:uppercase;letter-spacing:.08em;margin-top:4px;}
  .sb-item{display:flex;align-items:center;padding:5px 12px 5px 14px;color:#94a3b8;
           text-decoration:none;cursor:pointer;transition:background .1s;gap:7px;}
  .sb-item:hover{background:#1e293b;color:#e2e8f0;}
  .sb-active{background:#172554 !important;color:#93c5fd !important;border-left:3px solid #3b82f6;padding-left:11px;}
  .sb-sym{font-size:12px;font-weight:700;min-width:72px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .sb-name{font-size:10px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .sb-active .sb-name{color:#60a5fa;}
  /* ── Main content ── */
  .main-content{flex:1;overflow-y:auto;padding:24px 28px;}
  /* ── Page elements ── */
  h1{font-size:19px;font-weight:800;margin-bottom:3px;color:#0f172a;}
  .sub{font-size:12px;color:#64748b;margin-bottom:20px;}
  .card{background:#fff;border-radius:10px;box-shadow:0 1px 4px rgba(0,0,0,.07);
        padding:18px 20px;margin-bottom:18px;}
  .card h2{font-size:13px;font-weight:700;margin-bottom:12px;color:#374151;
           text-transform:uppercase;letter-spacing:.04em;}
  table{width:100%;border-collapse:collapse;}
  th{text-align:left;padding:7px 10px;font-size:10.5px;font-weight:700;
     color:#64748b;text-transform:uppercase;letter-spacing:.04em;
     border-bottom:2px solid #e5e7eb;white-space:nowrap;background:#f9fafb;}
  td{padding:8px 10px;font-size:12.5px;border-bottom:1px solid #f1f5f9;vertical-align:middle;}
  tr:last-child td{border-bottom:none;}
  tr:hover td{background:#f8fafc;}
  /* ── Badges ── */
  .badge{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;
         font-size:11px;font-weight:700;white-space:nowrap;}
  .high-bull{background:#dcfce7;color:#15803d;}
  .high-bear{background:#fee2e2;color:#b91c1c;}
  .mod-bull{background:#fef9c3;color:#854d0e;}
  .mod-bear{background:#ffedd5;color:#9a3412;}
  .low{background:#f1f5f9;color:#64748b;}
  /* ── Score bar ── */
  .bar-wrap{display:inline-flex;align-items:center;gap:6px;}
  .bar-bg{background:#e2e8f0;border-radius:4px;height:7px;width:72px;overflow:hidden;}
  .bar-fg{height:7px;border-radius:4px;}
  /* ── Stats row ── */
  .stat-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-bottom:18px;}
  .stat{background:#fff;border-radius:10px;padding:14px 16px;
        box-shadow:0 1px 4px rgba(0,0,0,.07);border-top:3px solid transparent;}
  .stat.green{border-top-color:#16a34a;}
  .stat.amber{border-top-color:#d97706;}
  .stat.blue{border-top-color:#3b82f6;}
  .stat.gray{border-top-color:#94a3b8;}
  .stat-val{font-size:24px;font-weight:800;line-height:1;margin-bottom:4px;}
  .stat-lbl{font-size:11px;color:#64748b;font-weight:500;}
  /* ── TF tabs ── */
  .tf-tabs{display:inline-flex;background:#e2e8f0;border-radius:7px;padding:3px;gap:2px;}
  .tf-tab{padding:5px 14px;border-radius:5px;font-size:12px;font-weight:500;
          text-decoration:none;color:#374151;transition:all .15s;}
  .tf-tab.active{background:#0f172a;color:#f8fafc;font-weight:700;}
  /* ── Misc ── */
  .win{color:#15803d;font-weight:700;}
  .loss{color:#b91c1c;font-weight:700;}
  .pending{color:#94a3b8;}
  details>summary{cursor:pointer;list-style:none;user-select:none;}
  details>summary::-webkit-details-marker{display:none;}
  .sig-tbl td{padding:2px 7px;font-size:11.5px;}
  a.sym-link{color:#2563eb;text-decoration:none;font-weight:700;}
  a.sym-link:hover{text-decoration:underline;}
  .err{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;
       padding:16px;color:#b91c1c;font-size:13px;}
  .sync-btn{padding:5px 13px;border-radius:6px;font-size:12px;font-weight:600;
            text-decoration:none;background:#0ea5e9;color:#fff;}
  /* ── Stock grid (Live Scan) ── */
  .stock-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;}
  .stock-card{background:#fff;border-radius:10px;box-shadow:0 1px 4px rgba(0,0,0,.07);
              padding:14px 16px;border-left:4px solid #e2e8f0;transition:box-shadow .15s;}
  .stock-card:hover{box-shadow:0 4px 12px rgba(0,0,0,.12);}
  .stock-card.bull{border-left-color:#16a34a;}
  .stock-card.bear{border-left-color:#dc2626;}
  .stock-card.mod{border-left-color:#d97706;}
  .sc-header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;}
  .sc-sym{font-size:15px;font-weight:800;color:#0f172a;}
  .sc-name{font-size:10px;color:#94a3b8;margin-top:1px;}
  .sc-price{font-size:14px;font-weight:700;color:#0f172a;}
  .sc-date{font-size:10px;color:#94a3b8;}
  .sc-scores{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;}
  .sc-score{font-size:11px;font-weight:600;}
  .sc-sigs{font-size:10px;color:#94a3b8;margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
</style>
</head>
<body>
<nav>
  <span class="brand">Drishti</span>
  <a href="/" class="${title === 'Live Scan' ? 'active' : ''}">Live Scan</a>
  <a href="/backtest" class="${title === 'Backtest' ? 'active' : ''}">Backtest</a>
  <a href="/sync" class="${title === 'Sync Data' ? 'active' : ''}">⬇ Sync Data</a>
  <span class="nav-spacer"></span>
  <span class="nav-hint">NSE • NIFTY 50</span>
</nav>
<div class="app-wrap">
  ${hasSidebar ? `<aside class="sidebar">${sidebar}</aside>` : ''}
  <div class="main-content">
${body}
  </div>
</div>
<script>
function filterSidebar(q) {
  q = (q || '').toLowerCase();
  let anySec = false;
  document.querySelectorAll('.sb-sector').forEach(sec => {
    let any = false;
    let el = sec.nextElementSibling;
    while (el && !el.classList.contains('sb-sec')) {
      const match = !q || el.dataset.sym.toLowerCase().includes(q) || (el.dataset.name||'').includes(q);
      el.style.display = match ? '' : 'none';
      if (match) any = true;
      el = el.nextElementSibling;
    }
    sec.style.display = any ? '' : 'none';
    if (any) anySec = true;
  });
}
</script>
</body>
</html>`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function gradeClass(grade, dir) {
  if (grade === 'HIGH')     return dir === 'bull' ? 'high-bull' : 'high-bear';
  if (grade === 'MODERATE') return dir === 'bull' ? 'mod-bull'  : 'mod-bear';
  return 'low';
}

function scoreBar(score, dir) {
  const color = score >= 60 ? (dir === 'bull' ? '#16a34a' : '#dc2626')
              : score >= 40 ? '#d97706'
              : '#d1d5db';
  return `<div class="bar-wrap">
    <div class="bar-bg"><div class="bar-fg" style="width:${score * 0.8}px;background:${color};"></div></div>
    <span style="font-size:12px;color:#374151;min-width:24px;">${score}</span>
  </div>`;
}

function sigRows(signals) {
  return signals.map(s => {
    const color = s.fired ? '#15803d' : '#9ca3af';
    return `<tr>
      <td style="color:${color};font-weight:bold;">${s.fired ? '✓' : '✗'}</td>
      <td style="color:${color};">${s.label}</td>
      <td style="color:${color};text-align:right;">${s.fired ? '+' + s.points : '—'}</td>
      <td style="color:#6b7280;font-size:11px;">${s.fired && s.detail ? s.detail : ''}</td>
    </tr>`;
  }).join('');
}

function loadSymbol(sym, fromYear = 3) {
  const to   = new Date().toISOString().slice(0, 10);
  const from = (() => { const d = new Date(); d.setFullYear(d.getFullYear() - fromYear); return d.toISOString().slice(0, 10); })();
  return get(sym, from, to);
}

// ── Route: / (Live Scan) ──────────────────────────────────────────────────────

app.get('/', (req, res) => {
  const symbols = (req.query.symbols || DEFAULT_SYMBOLS.join(',')).split(',').map(s => s.trim().toUpperCase());
  const now     = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

  const rows    = [];
  const details = [];

  for (const sym of symbols) {
    const candles = loadSymbol(sym);
    if (candles.length < 50) {
      rows.push(`<div class="stock-card" style="opacity:.5;">
        <div class="sc-sym">${sym}</div>
        <div class="sc-name" style="color:#94a3b8;margin-top:6px;font-size:11px;">No data — run <a href="/sync?symbol=${sym}" style="color:#3b82f6;">sync</a></div>
      </div>`);
      continue;
    }
    const features = buildFeatures(candles);
    const i        = candles.length - 1;
    const r        = reversalConfluence(candles, features, i);
    const close    = candles[i].close;
    const date     = candles[i].date;

    // Determine dominant signal direction for card styling
    const domScore = Math.max(r.bullish.score, r.bearish.score);
    const domDir   = r.bullish.score >= r.bearish.score ? 'bull' : 'bear';
    const cardCls  = domScore >= 65 ? (domDir === 'bull' ? 'bull' : 'bear')
                   : domScore >= 45 ? 'mod' : '';
    // Find stock name from NIFTY50_SECTORS
    const stockInfo = ALL_NIFTY50.find(x => x.sym === sym) || NIFTY_INDICES.find(x => x.sym === sym);
    const stockName  = stockInfo ? stockInfo.name : sym;
    const topSigs   = [...r.bullish.signals, ...r.bearish.signals].filter(s => s.fired).map(s => s.id).slice(0,4).join(', ') || '—';

    rows.push(`<a href="/backtest?symbol=${sym}" class="stock-card ${cardCls}" style="text-decoration:none;color:inherit;">
      <div class="sc-header">
        <div>
          <div class="sc-sym">${sym}</div>
          <div class="sc-name">${stockName}</div>
        </div>
        <div style="text-align:right;">
          <div class="sc-price">₹${close.toLocaleString('en-IN',{maximumFractionDigits:0})}</div>
          <div class="sc-date">${date}</div>
        </div>
      </div>
      <div class="sc-scores">
        <span class="badge ${gradeClass(r.bullish.grade,'bull')}" title="Bullish score">↑ ${r.bullish.score}</span>
        <span class="badge ${gradeClass(r.bearish.grade,'bear')}" title="Bearish score">↓ ${r.bearish.score}</span>
      </div>
      <div class="sc-sigs">${topSigs}</div>
    </a>`);

    details.push(`<details style="margin-bottom:12px;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
      <summary style="padding:11px 16px;background:#f9fafb;font-weight:600;font-size:14px;display:flex;justify-content:space-between;">
        <span>${sym} <span style="font-weight:400;color:#6b7280;font-size:12px;">· ${date} · ₹${close.toLocaleString('en-IN',{maximumFractionDigits:2})}</span></span>
        <span>
          <span class="badge ${gradeClass(r.bullish.grade,'bull')}">🔺 ${r.bullish.score}</span>
          <span class="badge ${gradeClass(r.bearish.grade,'bear')}" style="margin-left:4px;">🔻 ${r.bearish.score}</span>
        </span>
      </summary>
      <div style="padding:16px;display:flex;gap:24px;flex-wrap:wrap;">
        <div style="flex:1;min-width:260px;">
          <div style="font-weight:600;color:#15803d;margin-bottom:6px;">🔺 Bullish Reversal — ${r.bullish.score}/100</div>
          <table class="sig-tbl"><tbody>${sigRows(r.bullish.signals)}</tbody></table>
        </div>
        <div style="flex:1;min-width:260px;">
          <div style="font-weight:600;color:#dc2626;margin-bottom:6px;">🔻 Bearish Reversal — ${r.bearish.score}/100</div>
          <table class="sig-tbl"><tbody>${sigRows(r.bearish.signals)}</tbody></table>
        </div>
      </div>
    </details>`);
  }

  const body = `
<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;flex-wrap:wrap;gap:10px;">
  <div>
    <h1>Live Reversal Scan</h1>
    <div class="sub" style="margin-bottom:0;">Daily candles · As of ${now} IST · score threshold ≥${SIGNAL_THRESHOLD}</div>
  </div>
  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
    <form method="get" style="display:flex;gap:6px;align-items:center;">
      <input name="symbols" value="${symbols.join(',')}" placeholder="NIFTY,RELIANCE,…"
             style="padding:6px 10px;border:1px solid #e2e8f0;border-radius:6px;font-size:12px;min-width:200px;outline:none;">
      <button type="submit" style="padding:6px 14px;background:#0f172a;color:#fff;border:none;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;">Scan</button>
    </form>
    <a href="/" class="sync-btn" style="background:#64748b;">↻ Refresh</a>
  </div>
</div>

<div class="stock-grid">
${rows.join('')}
</div>

<div class="card" style="margin-top:18px;">
  <h2>Signal Breakdown</h2>
  ${details.join('')}
</div>`;

  res.send(shell('Live Scan', body));
});

// ── Route: /backtest ──────────────────────────────────────────────────────────

app.get('/backtest', (req, res) => {
  const symbol = (req.query.symbol || 'NIFTY').toUpperCase();
  const tf     = TF_CONFIG[req.query.tf] ? req.query.tf : 'weekly';
  const cfg    = TF_CONFIG[tf];

  const daily = loadSymbol(symbol, cfg.histYears);
  if (daily.length < 20) {
    const stockInfo = ALL_NIFTY50.find(x => x.sym === symbol) || NIFTY_INDICES.find(x => x.sym === symbol);
    const stockName = stockInfo ? stockInfo.name : symbol;
    const syncUrl   = `/sync?symbol=${symbol}&back=${encodeURIComponent('/backtest?symbol='+symbol+'&tf='+tf)}`;
    const noDataBody = `
<div style="max-width:480px;margin:60px auto;text-align:center;">
  <div style="font-size:48px;margin-bottom:16px;">📭</div>
  <h1 style="margin-bottom:8px;">${symbol}</h1>
  <div style="color:#64748b;font-size:14px;margin-bottom:28px;">${stockName} · No historical data found in local database</div>
  <a href="${syncUrl}"
     style="display:inline-block;padding:12px 28px;background:#0f172a;color:#fff;
            border-radius:8px;text-decoration:none;font-size:14px;font-weight:700;margin-bottom:16px;">
    ⬇ Sync ${symbol} Now
  </a>
  <div style="color:#94a3b8;font-size:12px;">Downloads NSE CM Bhavcopy (free, no API key required)</div>
</div>`;
    return res.send(shell('Backtest', noDataBody, buildSidebar(symbol, tf)));
  }

  const candles  = cfg.fn(daily).filter(c => !c.partial);
  const keyField = cfg.keyField;

  if (candles.length < cfg.warmup + 2) {
    const syncUrl2 = `/sync?symbol=${symbol}&back=${encodeURIComponent('/backtest?symbol='+symbol+'&tf='+tf)}`;
    const thinBody = `
<div style="max-width:480px;margin:60px auto;text-align:center;">
  <div style="font-size:48px;margin-bottom:16px;">📉</div>
  <h1 style="margin-bottom:8px;">${symbol}</h1>
  <div style="color:#64748b;font-size:14px;margin-bottom:8px;">
    Only <strong>${candles.length}</strong> ${cfg.candleLabel} available — need at least <strong>${cfg.warmup + 2}</strong> for <em>${cfg.label}</em>.
  </div>
  <div style="color:#94a3b8;font-size:12px;margin-bottom:28px;">Try syncing more history or switch to <a href="/backtest?symbol=${symbol}&tf=weekly" style="color:#3b82f6;">Weekly trade</a> view.</div>
  <a href="${syncUrl2}"
     style="display:inline-block;padding:12px 28px;background:#0f172a;color:#fff;
            border-radius:8px;text-decoration:none;font-size:14px;font-weight:700;">
    ⬇ Sync More Data
  </a>
</div>`;
    return res.send(shell('Backtest', thinBody, buildSidebar(symbol, tf)));
  }

  const features  = buildFeatures(candles);
  const getTide   = buildTideGetter(daily, cfg);  // higher TF trend getter

  // ── Run confluence on each bar ────────────────────────────────────────────
  const signals = [];
  for (let i = cfg.warmup; i < candles.length; i++) {
    const tideTrend = getTide(candles[i]);
    const r     = reversalConfluence(candles, features, i, { tideTrend, levelLookback: cfg.levelLookback });
    const close = candles[i].close;
    const label = candles[i][keyField];

    const bullFired = r.bullish.score >= SIGNAL_THRESHOLD;
    const bearFired = r.bearish.score >= SIGNAL_THRESHOLD;
    if (!bullFired && !bearFired) continue;

    const dir       = r.bullish.score >= r.bearish.score ? 'BULL' : 'BEAR';
    const score     = dir === 'BULL' ? r.bullish.score : r.bearish.score;
    const grade     = dir === 'BULL' ? r.bullish.grade : r.bearish.grade;
    const firedSigs = (dir === 'BULL' ? r.bullish : r.bearish).signals
                        .filter(s => s.fired).map(s => s.id);
    const allFired  = [...r.bullish.signals, ...r.bearish.signals]
                        .filter(s => s.fired);

    let outcome = null, pctMove = null, correct = null;
    const fwdIdx = i + cfg.fwdBars;
    if (fwdIdx < candles.length) {
      const fwdClose = candles[fwdIdx].close;
      pctMove  = ((fwdClose - close) / close) * 100;
      correct  = dir === 'BULL' ? pctMove >= OUTCOME_PCT : pctMove <= -OUTCOME_PCT;
      outcome  = `${pctMove >= 0 ? '+' : ''}${pctMove.toFixed(1)}%`;
    }

    const side = dir === 'BULL' ? r.bullish : r.bearish;
    signals.push({ label, close, dir, trend: r.trend, score, grade, firedSigs, allFired,
                   sl: side.sl, target: side.target, rr: side.rr,
                   outcome, pctMove, correct });
  }

  // ── Stats ─────────────────────────────────────────────────────────────────
  const withOutcome = signals.filter(s => s.correct !== null);
  const highSigs    = withOutcome.filter(s => s.grade === 'HIGH');
  const modSigs     = withOutcome.filter(s => s.grade === 'MODERATE');
  const hitRate     = arr => arr.length === 0 ? '—'
    : (arr.filter(s => s.correct).length / arr.length * 100).toFixed(0) + '%';

  // ── Sidebar ───────────────────────────────────────────────────────────────
  const sidebar = buildSidebar(symbol, tf);

  // ── Table rows ────────────────────────────────────────────────────────────
  const tableRows = signals.map(s => {
    const dirBadge   = s.dir === 'BULL'
      ? `<span class="badge high-bull">↑ Up</span>`
      : `<span class="badge high-bear">↓ Down</span>`;
    const gradeBadge = `<span class="badge ${gradeClass(s.grade, s.dir==='BULL'?'bull':'bear')}">${s.grade} ${s.score}</span>`;

    let outcomeCell = `<span class="pending">—</span>`;
    if (s.outcome !== null) {
      const cls  = s.correct ? 'win' : 'loss';
      outcomeCell = `<span class="${cls}">${s.correct ? '✓' : '✗'} ${s.outcome}</span>`;
    }

    // Signal detail popover via title
    const sigDetail = s.allFired.map(x => `+${x.points} ${x.label}${x.detail?' ('+x.detail+')':''}`).join('\n');

    const trendBadge = s.trend === 'UP'
      ? `<span class="badge" style="background:#dcfce7;color:#15803d;">↑ UP</span>`
      : s.trend === 'DOWN'
      ? `<span class="badge" style="background:#fee2e2;color:#dc2626;">↓ DOWN</span>`
      : `<span class="badge" style="background:#f1f5f9;color:#64748b;">→ SIDE</span>`;

    // R:R cell — green if ≥3 (tradeable), amber if 2–3, red if <2 or missing
    let rrCell;
    if (s.rr === null || s.rr === undefined) {
      rrCell = `<span style="color:#9ca3af;font-size:11px;">—</span>`;
    } else {
      const rrColor = s.rr >= 3 ? '#15803d' : s.rr >= 2 ? '#d97706' : '#dc2626';
      const rrFlag  = s.rr < 3 ? ' ⚠' : '';
      rrCell = `<span style="font-weight:600;font-size:12px;color:${rrColor};">${s.rr.toFixed(1)}${rrFlag}</span>`;
    }

    return `<tr title="${sigDetail}">
      <td style="font-size:12px;color:#6b7280;">${s.label}</td>
      <td style="text-align:right;">₹${s.close.toLocaleString('en-IN',{maximumFractionDigits:0})}</td>
      <td>${trendBadge}</td>
      <td>${dirBadge}</td>
      <td>${gradeBadge}</td>
      <td>${scoreBar(s.score, s.dir==='BULL'?'bull':'bear')}</td>
      <td style="font-size:11px;color:#6b7280;">${s.firedSigs.slice(0,3).join(', ')}</td>
      <td>${rrCell}</td>
      <td>${outcomeCell}</td>
    </tr>`;
  }).join('');

  // TF tab switcher
  const tfSwitcher = `<div class="tf-tabs">` +
    Object.keys(TF_CONFIG).map(t => {
      const c = TF_CONFIG[t];
      return `<a class="tf-tab${t === tf ? ' active' : ''}" href="/backtest?symbol=${symbol}&tf=${t}"
        title="${c.candleLabel} · ${c.fwdLabel} forward">${c.label.replace(' trade','')}</a>`;
    }).join('') + `</div>`;

  const body = `
<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:10px;">
  <div>
    <h1>${symbol} — Reversal Backtest</h1>
    <div class="sub" style="margin-bottom:0;">${cfg.label} · <strong>${cfg.candleLabel}</strong> · outcome ≥${OUTCOME_PCT}% in ${cfg.fwdLabel}</div>
  </div>
  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
    ${tfSwitcher}
    <a class="sync-btn" href="/sync?symbol=${symbol}&back=${encodeURIComponent('/backtest?symbol='+symbol+'&tf='+tf)}">⬇ Sync</a>
  </div>
</div>

<div class="stat-row">
  <div class="stat blue">
    <div class="stat-val">${signals.length}</div>
    <div class="stat-lbl">Signals detected (≥${SIGNAL_THRESHOLD})</div>
  </div>
  <div class="stat green">
    <div class="stat-val" style="color:#15803d;">${hitRate(highSigs)}</div>
    <div class="stat-lbl">HIGH hit rate · ${highSigs.length} signals</div>
  </div>
  <div class="stat amber">
    <div class="stat-val" style="color:#d97706;">${hitRate(modSigs)}</div>
    <div class="stat-lbl">MODERATE hit rate · ${modSigs.length} signals</div>
  </div>
  <div class="stat gray">
    <div class="stat-val">${hitRate(withOutcome)}</div>
    <div class="stat-lbl">Overall hit rate · ${withOutcome.length} with outcome</div>
  </div>
</div>

<div class="card">
  <h2>All Signals <span style="font-weight:400;text-transform:none;font-size:11px;color:#94a3b8;letter-spacing:0;">hover a row to see breakdown</span></h2>
  <table>
    <thead><tr>
      <th>${cfg.label.split(' ')[0]}</th>
      <th style="text-align:right;">Close</th>
      <th title="EMA 5/13/26/50 stack trend before this signal">Trend</th>
      <th title="Predicted reversal direction">Prediction</th>
      <th>Grade</th>
      <th>Score</th>
      <th>Top Signals</th>
      <th title="Risk:Reward — SMM requires ≥3">R:R</th>
      <th>Outcome (${cfg.fwdLabel})</th>
    </tr></thead>
    <tbody>${tableRows || `<tr><td colspan="9" style="color:#94a3b8;padding:20px;text-align:center;">No signals at threshold ${SIGNAL_THRESHOLD}. Try syncing more data.</td></tr>`}</tbody>
  </table>
</div>`;

  res.send(shell('Backtest', body, sidebar));
});

// ── Route: /sync  (sync UI page) ─────────────────────────────────────────────

app.get('/sync', (req, res) => {
  const symbol  = (req.query.symbol || '').toUpperCase();
  const back    = req.query.back || '/';
  // All syncable symbols: indices first, then all NIFTY 50
  const syncSyms = [
    ...NIFTY_INDICES.map(x => x.sym),
    ...ALL_NIFTY50.map(x => x.sym),
  ];

  const options = syncSyms.map(s =>
    `<option value="${s}" ${s === symbol ? 'selected' : ''}>${s}</option>`
  ).join('');

  const body = `
<h1>Sync Data</h1>
<div class="sub">Downloads NSE CM Bhavcopy (free, no API key). Incremental — only fetches missing dates.</div>

<div class="card" style="max-width:520px;">
  <h2>Select Symbol</h2>
  <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
    <div>
      <label style="font-size:12px;color:#6b7280;display:block;margin-bottom:4px;">Symbol</label>
      <select id="sym" style="padding:8px 12px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;min-width:160px;">
        ${options}
      </select>
    </div>
    <div>
      <label style="font-size:12px;color:#6b7280;display:block;margin-bottom:4px;">From date (optional)</label>
      <input id="from" type="date" style="padding:8px 12px;border:1px solid #d1d5db;border-radius:6px;font-size:14px;"
             placeholder="leave blank = last stored date">
    </div>
    <button id="startBtn" onclick="startSync()"
      style="padding:8px 20px;background:#0ea5e9;color:#fff;border:none;border-radius:6px;
             font-size:14px;font-weight:600;cursor:pointer;">▶ Start Sync</button>
  </div>
</div>

<div class="card" id="logCard" style="display:none;">
  <h2>Sync Log <span id="status" style="font-size:12px;font-weight:400;color:#6b7280;margin-left:8px;"></span></h2>
  <div id="log"
    style="font-family:monospace;font-size:12px;background:#0f172a;color:#94a3b8;
           padding:16px;border-radius:6px;height:360px;overflow-y:auto;white-space:pre-wrap;"></div>
  <div id="doneBar" style="display:none;margin-top:12px;">
    <a id="backLink" href="${back}"
       style="display:inline-block;padding:8px 18px;background:#1e293b;color:#fff;
              border-radius:6px;text-decoration:none;font-size:13px;font-weight:500;">← Back</a>
    <a href="/sync"
       style="display:inline-block;padding:8px 18px;background:#e5e7eb;color:#374151;
              border-radius:6px;text-decoration:none;font-size:13px;font-weight:500;margin-left:8px;">Sync another</a>
  </div>
</div>

<script>
function startSync() {
  const sym  = document.getElementById('sym').value;
  const from = document.getElementById('from').value;
  if (!sym) return;

  document.getElementById('logCard').style.display = 'block';
  document.getElementById('startBtn').disabled = true;
  document.getElementById('startBtn').textContent = '⏳ Syncing…';
  document.getElementById('status').textContent = 'running…';

  const log  = document.getElementById('log');
  const url  = '/sync/run?symbol=' + sym + (from ? '&from=' + from : '');
  const es   = new EventSource(url);

  es.onmessage = e => {
    const d = JSON.parse(e.data);
    if (d.line) {
      log.textContent += d.line + '\\n';
      log.scrollTop = log.scrollHeight;
    }
    if (d.done) {
      es.close();
      document.getElementById('status').textContent = d.code === 0 ? '✓ done' : '✗ exited with code ' + d.code;
      document.getElementById('status').style.color = d.code === 0 ? '#16a34a' : '#dc2626';
      document.getElementById('startBtn').textContent = '▶ Start Sync';
      document.getElementById('startBtn').disabled = false;
      document.getElementById('doneBar').style.display = 'block';
      // Update back link to reflect newly synced symbol
      document.getElementById('backLink').href = '/backtest?symbol=' + sym;
    }
  };
  es.onerror = () => {
    log.textContent += '\\n[connection lost]\\n';
    es.close();
    document.getElementById('status').textContent = 'error';
    document.getElementById('status').style.color = '#dc2626';
    document.getElementById('startBtn').disabled = false;
    document.getElementById('startBtn').textContent = '▶ Start Sync';
  };
}
</script>`;

  res.send(shell('Sync Data', body));
});

// ── Route: /sync/run  (SSE stream of sync-daily.js output) ───────────────────

app.get('/sync/run', (req, res) => {
  const symbol  = (req.query.symbol || '').toUpperCase();
  const fromArg = req.query.from || null;
  if (!symbol) { res.status(400).end(); return; }

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);

  const args = ['sync-daily.js', '--symbols', symbol];
  if (fromArg) args.push('--from', fromArg);

  const proc = spawn(process.execPath, args, {
    cwd: path.resolve(__dirname),
    env: process.env,
  });

  proc.stdout.on('data', chunk => {
    chunk.toString().split('\n').filter(l => l.trim()).forEach(line => send({ line }));
  });
  proc.stderr.on('data', chunk => {
    chunk.toString().split('\n').filter(l => l.trim()).forEach(line => send({ line: '[err] ' + line }));
  });
  proc.on('close', code => {
    send({ done: true, code });
    res.end();
  });

  req.on('close', () => { try { proc.kill(); } catch (_) {} });
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\nDrishti Report Server running at http://localhost:${PORT}`);
  console.log(`  Live Scan : http://localhost:${PORT}/`);
  console.log(`  Backtest  : http://localhost:${PORT}/backtest?symbol=NIFTY\n`);
});
