/**
 * @file overlay.ts
 * @description Turns one ORB setup's day record into generic chart inputs (box, price lines,
 *              level segments, markers). Used by the backtest day replay and the live paper view;
 *              an open trade (no exit yet) draws its stop up to the last candle.
 */

import type { ChartBox, ChartLevel, ChartMarker, ChartPriceLine } from '../charts/types';
import type { Direction, SetupId } from '../api/orb';
import { fmt, SETUP_COLOR } from './format';

export interface OverlayTrade {
  direction: Direction;
  signalTs: string;
  entryTs: string;
  entryPrice: number;
  stopLevel: number;
  stopSignalTs: string | null;
  exitTs: string | null;
  exitPrice: number | null;
  exitReason: string | null;
  netPts?: number | null;
}

export interface OverlayRecord {
  date: string;
  setup: SetupId;
  orHigh?: number | null;
  orLow?: number | null;
  rangePct?: number | null;
  breakoutTs?: string | null;
  breakoutSide?: 'UP' | 'DOWN' | null;
  pullbackTs?: string | null;
  trade: OverlayTrade | null;
}

export const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

export function buildOverlay(rec: OverlayRecord, orEnd: string, lastTs: string) {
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
  if (lastTs > orEndTs) {
    levels.push({ fromTs: orEndTs, toTs: lastTs, price: rec.orHigh, color: hexA(color, 0.5), dashed: true });
    levels.push({ fromTs: orEndTs, toTs: lastTs, price: rec.orLow, color: hexA(color, 0.5), dashed: true });
  }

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
    if (t.entryTs <= lastTs) {
      markers.push({ ts: t.entryTs, position: 'atPrice', price: t.entryPrice, shape: 'circle', color: '#0f172a', text: `Fill ${fmt(t.entryPrice, 2)}` });
      const stopTo = t.exitTs && t.exitTs <= lastTs ? t.exitTs : lastTs;
      if (stopTo > t.entryTs) levels.push({ fromTs: t.entryTs, toTs: stopTo, price: t.stopLevel, color: '#dc2626', width: 2, label: `SL ${fmt(t.stopLevel, 2)}` });
    }
    if (t.stopSignalTs) {
      markers.push({ ts: t.stopSignalTs, position: long ? 'below' : 'above', shape: 'square', color: '#dc2626', text: 'SL close' });
    }
    if (t.exitTs && t.exitPrice != null && t.exitTs <= lastTs) {
      const net = t.netPts ?? 0;
      markers.push({
        ts: t.exitTs, position: 'atPrice', price: t.exitPrice, shape: 'square',
        color: net > 0 ? '#16a34a' : '#dc2626',
        text: `Exit ${t.exitReason ?? ''} ${net > 0 ? '+' : ''}${fmt(net)}`,
      });
    }
  }
  return { markers, priceLines, boxes, levels };
}
