/**
 * @file DayReplay.tsx
 * @description Day-by-day visual audit. Draws one setup's opening range, breakout / pullback,
 *              signal candle, next-open fill, stop level, stop-close candle and exit on the 1m
 *              chart, and explains why no trade was taken on skipped days.
 */

import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchDay, type DayRow, type DaySetupRecord, type Meta, type SetupId } from '../api/orb';
import { CandleChart } from '../charts/CandleChart';
import type { ChartBox, ChartLevel, ChartMarker, ChartPriceLine } from '../charts/types';
import { explainOutcome, fmt, SETUP_COLOR, SETUP_IDS, SETUP_LABEL, shortOutcome, signClass, weekdayName } from './format';

export interface ReplayTarget {
  date: string;
  setup: SetupId;
}

interface Props {
  meta: Meta;
  symbol: string;
  cost: number;
  days: DayRow[];
  target: ReplayTarget | null;
  onTarget: (t: ReplayTarget) => void;
}

const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

/** Generic chart inputs for one setup's day record. */
function buildOverlay(rec: DaySetupRecord, orEnd: string, lastTs: string) {
  const color = SETUP_COLOR[rec.setup];
  const markers: ChartMarker[] = [];
  const priceLines: ChartPriceLine[] = [];
  const boxes: ChartBox[] = [];
  const levels: ChartLevel[] = [];
  const t = rec.trade;
  if (rec.orHigh == null || rec.orLow == null) return { markers, priceLines, boxes, levels };

  const orEndTs = `${rec.date} ${orEnd}`;
  boxes.push({
    fromTs: `${rec.date} 09:15`, toTs: orEndTs, high: rec.orHigh, low: rec.orLow,
    fill: hexA(color, 0.1), border: color,
    label: `OR ${rec.setup} 09:15–${orEnd}${rec.rangePct != null ? ` · ${rec.rangePct.toFixed(2)}%` : ''}`,
  });
  const stopSide = t ? (t.direction === 'LONG' ? 'low' : 'high') : null;
  priceLines.push({ price: rec.orHigh, color: stopSide === 'high' ? '#dc2626' : color, title: stopSide === 'high' ? 'OR H · SL' : 'OR H', style: 'dashed' });
  priceLines.push({ price: rec.orLow, color: stopSide === 'low' ? '#dc2626' : color, title: stopSide === 'low' ? 'OR L · SL' : 'OR L', style: 'dashed' });
  levels.push({ fromTs: orEndTs, toTs: lastTs, price: rec.orHigh, color: hexA(color, 0.5), dashed: true });
  levels.push({ fromTs: orEndTs, toTs: lastTs, price: rec.orLow, color: hexA(color, 0.5), dashed: true });

  if (rec.breakoutTs) {
    const up = rec.breakoutSide === 'UP';
    markers.push({ ts: rec.breakoutTs, position: up ? 'above' : 'below', shape: 'circle', color: '#f59e0b', text: 'BO' });
  }
  if (rec.pullbackTs) {
    markers.push({ ts: rec.pullbackTs, position: rec.breakoutSide === 'UP' ? 'below' : 'above', shape: 'circle', color: '#64748b', text: 'PB' });
  }
  if (t) {
    const long = t.direction === 'LONG';
    markers.push({
      ts: t.signalTs, position: long ? 'below' : 'above', shape: long ? 'arrowUp' : 'arrowDown',
      color, text: long ? 'Signal ▲' : 'Signal ▼',
    });
    markers.push({ ts: t.entryTs, position: 'atPrice', price: t.entryPrice, shape: 'circle', color: '#0f172a', text: `Fill ${fmt(t.entryPrice, 2)}` });
    levels.push({ fromTs: t.entryTs, toTs: t.exitTs, price: t.stopLevel, color: '#dc2626', width: 2, label: `SL ${fmt(t.stopLevel, 2)}` });
    if (t.stopSignalTs) {
      markers.push({ ts: t.stopSignalTs, position: long ? 'below' : 'above', shape: 'square', color: '#dc2626', text: 'SL close' });
    }
    markers.push({
      ts: t.exitTs, position: 'atPrice', price: t.exitPrice, shape: 'square',
      color: t.netPts > 0 ? '#16a34a' : '#dc2626',
      text: `Exit ${t.exitReason} ${t.netPts > 0 ? '+' : ''}${fmt(t.netPts)}`,
    });
  }
  return { markers, priceLines, boxes, levels };
}

export function DayReplay({ meta, symbol, cost, days, target, onTarget }: Props) {
  const [tradesOnly, setTradesOnly] = useState(false);
  const fallback = days.length ? { date: days[days.length - 1].date, setup: (Object.keys(days[days.length - 1].setups)[0] || 'A') as SetupId } : null;
  const cur = target ?? fallback;

  const navDates = useMemo(() => days
    .filter((d) => !tradesOnly || (cur && d.setups[cur.setup] && 'tradeId' in d.setups[cur.setup]!))
    .map((d) => d.date), [days, tradesOnly, cur?.setup]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = useQuery({
    queryKey: ['orb-day', symbol, cur?.date, cost],
    queryFn: () => fetchDay(symbol, cur!.date, cost),
    enabled: !!cur,
  });

  const idx = cur ? navDates.indexOf(cur.date) : -1;
  const prev = idx > 0 ? navDates[idx - 1] : idx === -1 && cur ? [...navDates].reverse().find((d) => d < cur.date) : undefined;
  const next = idx >= 0 && idx < navDates.length - 1 ? navDates[idx + 1] : idx === -1 && cur ? navDates.find((d) => d > cur.date) : undefined;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT' || !cur) return;
      if (e.key === 'ArrowLeft' && prev) onTarget({ ...cur, date: prev });
      if (e.key === 'ArrowRight' && next) onTarget({ ...cur, date: next });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cur, prev, next, onTarget]);

  const day = q.data;
  const rec = cur && day ? day.setups[cur.setup] : undefined;
  const cfg = cur ? meta.setups[cur.setup] : undefined;
  const overlay = useMemo(() => (rec && cfg && day && day.candles.length
    ? buildOverlay(rec, cfg.orEnd, day.candles[day.candles.length - 1].ts)
    : { markers: [], priceLines: [], boxes: [], levels: [] }), [rec, cfg, day]);

  if (!cur) return <div className="card muted">No trading days in the current filter.</div>;
  const t = rec?.trade;

  return (
    <div className="replay">
      <div className="card replay-main">
        <div className="replay-bar">
          <button onClick={() => prev && onTarget({ ...cur, date: prev })} disabled={!prev} title="Previous day (←)">‹ Prev</button>
          <input type="date" value={cur.date} onChange={(e) => e.target.value && onTarget({ ...cur, date: e.target.value })} />
          <span className="muted">{weekdayName(cur.date)}</span>
          <button onClick={() => next && onTarget({ ...cur, date: next })} disabled={!next} title="Next day (→)">Next ›</button>
          <label className="check">
            <input type="checkbox" checked={tradesOnly} onChange={(e) => setTradesOnly(e.target.checked)} />
            only days Setup {cur.setup} traded
          </label>
          <span className="grow" />
          <div className="seg">
            {SETUP_IDS.map((id) => (
              <button key={id} className={cur.setup === id ? 'on' : ''}
                style={cur.setup === id ? { background: SETUP_COLOR[id], borderColor: SETUP_COLOR[id] } : undefined}
                onClick={() => onTarget({ ...cur, setup: id })}>Setup {id}</button>
            ))}
          </div>
        </div>
        {q.isError && <div className="error">{(q.error as Error).message}</div>}
        {day && <CandleChart candles={day.candles} {...overlay} height={520} />}
        {!day && !q.isError && <div className="chart-placeholder">Loading {cur.date}…</div>}
        <div className="muted small legend-note">
          Box = opening range · BO / PB = breakout / pullback candle · Signal = candle that closed beyond the range ·
          Fill = next candle open · red SL line = stop (a close beyond it exits at the next open) · SL close = that candle · ■ Exit. Scroll to zoom, drag to pan.
        </div>
      </div>

      <div className="card replay-side">
        <div className="card-title">{cur.date} · {symbol}</div>
        <div className="day-setups">
          {SETUP_IDS.map((id) => {
            const r = day?.setups[id];
            const traded = r?.trade;
            return (
              <button key={id} className={`day-setup ${cur.setup === id ? 'active' : ''}`} onClick={() => onTarget({ ...cur, setup: id })}>
                <span className="badge" style={{ background: SETUP_COLOR[id] }}>{id}</span>
                {traded
                  ? <span className={signClass(traded.netPts)}>{traded.direction === 'LONG' ? 'Long' : 'Short'} {traded.netPts > 0 ? '+' : ''}{fmt(traded.netPts)}</span>
                  : <span className="muted">{r ? shortOutcome(r.state, r.skipped || r.reason) : '…'}</span>}
              </button>
            );
          })}
        </div>

        {rec && cfg && (
          <>
            <div className="sub-title">{SETUP_LABEL[cur.setup]}</div>
            <table className="kv">
              <tbody>
                <tr><td>OR window</td><td>09:15–{cfg.orEnd}</td></tr>
                {rec.orHigh != null && rec.orLow != null && (
                  <tr><td>OR high / low</td><td>{fmt(rec.orHigh, 2)} / {fmt(rec.orLow, 2)}</td></tr>
                )}
                {rec.rangePct != null && (
                  <tr><td>Range</td><td>{fmt(rec.rangePct, 2)}%{cfg.rangeFilter ? ` (needs ${cfg.rangeFilter.op === 'GT' ? '>' : '≤'} ${cfg.rangeFilter.pct}%)` : ''}</td></tr>
                )}
                <tr><td>Entry cutoff</td><td>fill before {cfg.entryCutoff}{cfg.retestWindowMin ? `, ≤ ${cfg.retestWindowMin} min after breakout` : ''}</td></tr>
                {rec.breakoutTs && <tr><td>Breakout</td><td>{rec.breakoutTs.slice(11)} ({rec.breakoutSide === 'UP' ? 'above' : 'below'})</td></tr>}
                {rec.pullbackTs && <tr><td>Pullback</td><td>{rec.pullbackTs.slice(11)}</td></tr>}
              </tbody>
            </table>

            {t ? (
              <>
                <div className="sub-title">Trade</div>
                <table className="kv">
                  <tbody>
                    <tr><td>Direction</td><td className={t.direction === 'LONG' ? 'pos' : 'neg'}>{t.direction}</td></tr>
                    <tr><td>Signal candle</td><td>{t.signalTs.slice(11)} close</td></tr>
                    <tr><td>Fill (next open)</td><td>{t.entryTs.slice(11)} @ {fmt(t.entryPrice, 2)}</td></tr>
                    <tr><td>Stop level</td><td>{fmt(t.stopLevel, 2)} · risk {fmt(t.riskPts)} pts</td></tr>
                    {t.stopSignalTs && <tr><td>Stop close</td><td>{t.stopSignalTs.slice(11)}</td></tr>}
                    <tr><td>Exit</td><td>{t.exitTs.slice(11)} @ {fmt(t.exitPrice, 2)} ({t.exitReason})</td></tr>
                    <tr><td>Gross</td><td className={signClass(t.grossPts)}>{fmt(t.grossPts)} pts</td></tr>
                    <tr><td>Net (cost {cost})</td><td className={`strong ${signClass(t.netPts)}`}>{fmt(t.netPts)} pts</td></tr>
                    <tr><td>R</td><td className={signClass(t.r)}>{fmt(t.r, 2)}</td></tr>
                  </tbody>
                </table>
              </>
            ) : (
              <div className="no-trade">
                <div className="sub-title">No trade</div>
                {explainOutcome(rec.skipped ? 'SIGNALLED' : rec.state, rec.skipped || rec.reason, cfg, rec.rangePct)}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
