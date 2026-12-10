/**
 * @file CandleChart.tsx
 * @description Reusable intraday candlestick chart (Lightweight Charts v5) with markers,
 *              axis price lines, time-bounded boxes and level segments. No strategy logic:
 *              callers translate their own domain objects into the generic inputs below.
 */

import { useEffect, useRef } from 'react';
import {
  CandlestickSeries,
  createChart,
  createSeriesMarkers,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import type { Candle, ChartBox, ChartLevel, ChartMarker, ChartPriceLine } from './types';
import { OverlayPrimitive } from './OverlayPrimitive';
import { tsToTime } from './time';

export interface CandleChartProps {
  candles: Candle[];
  markers?: ChartMarker[];
  priceLines?: ChartPriceLine[];
  boxes?: ChartBox[];
  levels?: ChartLevel[];
  height?: number;
}

const LINE_STYLE = { solid: LineStyle.Solid, dashed: LineStyle.Dashed, dotted: LineStyle.Dotted };
const POSITION = { above: 'aboveBar', below: 'belowBar', atPrice: 'atPriceMiddle' } as const;

export function CandleChart({ candles, markers = [], priceLines = [], boxes = [], levels = [], height = 460 }: CandleChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const overlayRef = useRef<OverlayPrimitive | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);

  // Create once
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { color: '#ffffff' }, textColor: '#334155', fontSize: 11 },
      grid: { vertLines: { color: '#f1f5f9' }, horzLines: { color: '#f1f5f9' } },
      rightPriceScale: { borderColor: '#e2e8f0' },
      timeScale: { borderColor: '#e2e8f0', timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#16a34a', downColor: '#dc2626', borderVisible: false,
      wickUpColor: '#16a34a', wickDownColor: '#dc2626',
    });
    const overlay = new OverlayPrimitive();
    series.attachPrimitive(overlay);
    chartRef.current = chart;
    seriesRef.current = series;
    overlayRef.current = overlay;
    markersRef.current = createSeriesMarkers(series, []);
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      markersRef.current = null;
      overlayRef.current = null;
      priceLinesRef.current = [];
    };
  }, []);

  useEffect(() => {
    seriesRef.current?.setData(candles.map((c) => ({
      time: tsToTime(c.ts), open: c.open, high: c.high, low: c.low, close: c.close,
    })));
    chartRef.current?.timeScale().fitContent();
  }, [candles]);

  useEffect(() => {
    const list: SeriesMarker<Time>[] = [...markers]
      .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
      .map((m) => ({
        time: tsToTime(m.ts),
        position: POSITION[m.position],
        shape: m.shape,
        color: m.color,
        text: m.text,
        ...(m.position === 'atPrice' ? { price: m.price } : {}),
      }) as SeriesMarker<Time>);
    markersRef.current?.setMarkers(list);
  }, [markers]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    priceLinesRef.current.forEach((pl) => series.removePriceLine(pl));
    priceLinesRef.current = priceLines.map((pl) => series.createPriceLine({
      price: pl.price,
      color: pl.color,
      title: pl.title ?? '',
      lineWidth: (pl.width ?? 1) as 1 | 2 | 3 | 4,
      lineStyle: LINE_STYLE[pl.style ?? 'dashed'],
      axisLabelVisible: true,
    }));
  }, [priceLines]);

  useEffect(() => {
    overlayRef.current?.setData(boxes, levels);
  }, [boxes, levels]);

  return <div ref={containerRef} style={{ width: '100%', height }} />;
}
