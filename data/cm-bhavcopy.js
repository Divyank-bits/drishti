/**
 * @file cm-bhavcopy.js
 * @description NSE CM (equity) Bhavcopy + NSE indices daily fetcher.
 *              Downloads one file per trading day, extracts OHLCV for all
 *              requested symbols in one pass, writes to daily_candles table.
 *
 * CM equity URL:
 *   https://nsearchives.nseindia.com/content/historical/EQUITIES/YYYY/MMM/cm{DDMMMYYYY}bhav.csv.zip
 *
 * NSE indices URL:
 *   https://nsearchives.nseindia.com/content/indices/ind_close_all_{DDMMYYYY}.csv
 */

'use strict';

const zlib  = require('zlib');
const axios = require('axios');
const { writeDaily } = require('./db');

const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

// Map system symbol → NSE index name as it appears in ind_close_all CSV
const INDEX_MAP = {
  NIFTY:     'Nifty 50',
  BANKNIFTY: 'Nifty Bank',
  FINNIFTY:  'Nifty Financial Services',
  NIFTYIT:   'Nifty IT',
  MIDCAP:    'Nifty Midcap 100',
};

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [CMBhavcopy] [${level}] ${msg}`);
}

function isoToNse(isoDate) {
  const d = new Date(isoDate + 'T00:00:00Z');
  return {
    dd:   String(d.getUTCDate()).padStart(2, '0'),
    mm:   String(d.getUTCMonth() + 1).padStart(2, '0'),
    mon:  MONTHS[d.getUTCMonth()],
    yyyy: String(d.getUTCFullYear()),
  };
}

function cmUrl(isoDate) {
  const { dd, mon, yyyy } = isoToNse(isoDate);
  return `https://nsearchives.nseindia.com/content/historical/EQUITIES/${yyyy}/${mon}/cm${dd}${mon}${yyyy}bhav.csv.zip`;
}

function indexUrl(isoDate) {
  const { dd, mm, yyyy } = isoToNse(isoDate);
  return `https://nsearchives.nseindia.com/content/indices/ind_close_all_${dd}${mm}${yyyy}.csv`;
}

// ── Network helpers ───────────────────────────────────────────────────────────

async function fetchBuffer(url) {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.5',
      'Referer': 'https://www.nseindia.com/',
    },
    maxRedirects: 5,
    validateStatus: s => s < 500,
  });
  if (res.status === 404) throw new Error(`HTTP 404: ${url}`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${url}`);
  return Buffer.from(res.data);
}

function unzipBuffer(buf) {
  return new Promise((resolve, reject) => {
    // ZIP: magic PK\x03\x04
    if (buf.length > 30 && buf[0] === 0x50 && buf[1] === 0x4B &&
        buf[2] === 0x03 && buf[3] === 0x04) {
      const compression = buf.readUInt16LE(8);
      const filenameLen = buf.readUInt16LE(26);
      const extraLen    = buf.readUInt16LE(28);
      const dataOffset  = 30 + filenameLen + extraLen;

      if (compression === 0) {
        resolve(buf.slice(dataOffset).toString('utf8'));
        return;
      }
      const compressedSize = buf.readUInt32LE(18);
      const compressed = compressedSize > 0
        ? buf.slice(dataOffset, dataOffset + compressedSize)
        : buf.slice(dataOffset);
      zlib.inflateRaw(compressed, (err, result) => {
        if (err) reject(new Error(`ZIP inflate failed: ${err.message}`));
        else resolve(result.toString('utf8'));
      });
      return;
    }
    // Gzip fallback, then plain text
    zlib.gunzip(buf, (err, result) => {
      if (!err) { resolve(result.toString('utf8')); return; }
      resolve(buf.toString('utf8'));
    });
  });
}

// ── CSV parsers ───────────────────────────────────────────────────────────────

/**
 * Parse NSE CM bhavcopy CSV.
 * Columns: SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,...
 * Only keeps SERIES=EQ rows that match symbolSet.
 */
function parseCMCsv(csvText, symbolSet, isoDate) {
  const lines = csvText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 2) return [];

  const header = lines[0].split(',').map(h => h.trim().toUpperCase());
  const col = name => header.indexOf(name);

  const iSym   = col('SYMBOL');
  const iSer   = col('SERIES');
  const iOpen  = col('OPEN');
  const iHigh  = col('HIGH');
  const iLow   = col('LOW');
  const iClose = col('CLOSE');
  const iVol   = col('TOTTRDQTY');

  if (iSym === -1 || iClose === -1) {
    log('WARN', `${isoDate}: unrecognised CM CSV header: ${lines[0].slice(0, 100)}`);
    return [];
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    if (parts.length < 6) continue;

    const symbol = (parts[iSym] || '').trim();
    if (!symbolSet.has(symbol)) continue;

    const series = (parts[iSer] || '').trim();
    if (series !== 'EQ') continue;  // skip BE, BZ, IL, etc.

    rows.push({
      symbol,
      date:   isoDate,
      open:   parseFloat(parts[iOpen])  || 0,
      high:   parseFloat(parts[iHigh])  || 0,
      low:    parseFloat(parts[iLow])   || 0,
      close:  parseFloat(parts[iClose]) || 0,
      volume: parseInt(parts[iVol], 10) || 0,
      source: 'nse-cm',
    });
  }
  return rows;
}

/**
 * Parse NSE ind_close_all CSV.
 * Columns: Index Name,Index Date,Open Index Value,High Index Value,Low Index Value,Closing Index Value,...
 */
function parseIndexCsv(csvText, indexSymbols, isoDate) {
  const lines = csvText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length < 2) return [];

  // Build reverse map: "Nifty 50" → "NIFTY"
  const nameToSymbol = {};
  for (const sym of indexSymbols) {
    const name = INDEX_MAP[sym];
    if (name) nameToSymbol[name] = sym;
  }

  const header = lines[0].split(',').map(h => h.trim());
  const iName  = header.findIndex(h => /index\s*name/i.test(h));
  const iOpen  = header.findIndex(h => /open/i.test(h));
  const iHigh  = header.findIndex(h => /high/i.test(h));
  const iLow   = header.findIndex(h => /low/i.test(h));
  const iClose = header.findIndex(h => /clos/i.test(h));

  if (iName === -1 || iClose === -1) {
    log('WARN', `${isoDate}: unrecognised index CSV header: ${lines[0].slice(0, 100)}`);
    return [];
  }

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    if (parts.length < 5) continue;

    const name   = (parts[iName] || '').trim();
    const symbol = nameToSymbol[name];
    if (!symbol) continue;

    rows.push({
      symbol,
      date:   isoDate,
      open:   parseFloat(parts[iOpen])  || 0,
      high:   parseFloat(parts[iHigh])  || 0,
      low:    parseFloat(parts[iLow])   || 0,
      close:  parseFloat(parts[iClose]) || 0,
      volume: 0,
      source: 'nse-index',
    });
  }
  return rows;
}

// ── Date helpers ──────────────────────────────────────────────────────────────

function tradingDays(from, to) {
  const days = [];
  const cur  = new Date(from + 'T00:00:00Z');
  const end  = new Date(to   + 'T00:00:00Z');
  while (cur <= end) {
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) days.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return days;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Sync OHLCV for the given symbols from NSE CM Bhavcopy (equity) and
 * NSE indices CSV. Downloads one file per trading day — all symbols in one pass.
 *
 * @param {string[]} symbols   e.g. ['NIFTY', 'RELIANCE', 'HDFCBANK', 'ASIANPAINT']
 * @param {string}   from      YYYY-MM-DD
 * @param {string}   to        YYYY-MM-DD
 * @param {{ concurrency?: number }} opts
 * @returns {Promise<{ synced, skipped, errors }>}
 */
async function syncSymbols(symbols, from, to, { concurrency = 2 } = {}) {
  const equitySet  = new Set(symbols.filter(s => !INDEX_MAP[s]));
  const indexSet   = new Set(symbols.filter(s =>  INDEX_MAP[s]));

  const days = tradingDays(from, to);
  log('INFO', `Symbols: ${symbols.join(', ')} | ${days.length} trading days | ${from} → ${to}`);

  let synced = 0, skipped = 0, errors = 0;

  for (let i = 0; i < days.length; i += concurrency) {
    const batch = days.slice(i, i + concurrency);

    await Promise.all(batch.map(async (date) => {
      const rows = [];

      // ── Equity (CM bhavcopy ZIP) ────────────────────────────────────────────
      if (equitySet.size > 0) {
        try {
          const buf = await fetchBuffer(cmUrl(date));
          if (buf.length > 0 && buf[0] === 0x3C) {
            throw new Error('Got HTML instead of ZIP (possible NSE firewall block)');
          }
          const csv = await unzipBuffer(buf);
          rows.push(...parseCMCsv(csv, equitySet, date));
        } catch (err) {
          if (err.message.includes('404')) {
            log('DEBUG', `${date}: CM bhavcopy not found (holiday or future date)`);
            skipped++;
            return;   // also skip index for this day — market was closed
          }
          log('WARN', `${date} equity: ${err.message}`);
          errors++;
        }
      }

      // ── Indices (plain CSV, no ZIP) ─────────────────────────────────────────
      if (indexSet.size > 0) {
        try {
          const buf = await fetchBuffer(indexUrl(date));
          const csv = buf.toString('utf8');
          rows.push(...parseIndexCsv(csv, indexSet, date));
        } catch (err) {
          if (!err.message.includes('404')) {
            log('WARN', `${date} index: ${err.message}`);
          }
        }
      }

      if (rows.length === 0) return;

      for (const row of rows) writeDaily(row);
      const stored = [...new Set(rows.map(r => r.symbol))].join(', ');
      log('INFO', `${date}: ${rows.length} row(s) stored [${stored}]`);
      synced++;
    }));
  }

  log('INFO', `Done — synced=${synced} skipped=${skipped} errors=${errors}`);
  return { synced, skipped, errors };
}

module.exports = { syncSymbols, INDEX_MAP };
