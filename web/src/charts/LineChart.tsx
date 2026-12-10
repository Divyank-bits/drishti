/**
 * @file LineChart.tsx
 * @description Reusable multi-series line chart on daily ('YYYY-MM-DD') time points,
 *              e.g. equity curves. Series are rebuilt whenever the spec list changes.
 */

import { useEffect, useRef } from 'react';
import { createChart, LineSeries, type IChartApi, type ISeriesApi } from 'lightweight-charts';
import type { LineSeriesSpec } from './types';

export interface LineChartProps {
  series: LineSeriesSpec[];
  height?: number;
  /** Draws a zero baseline on the first series. */
  zeroLine?: boolean;
}

export function LineChart({ series, height = 300, zeroLine = true }: LineChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const linesRef = useRef<ISeriesApi<'Line'>[]>([]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { color: '#ffffff' }, textColor: '#334155', fontSize: 11 },
      grid: { vertLines: { color: '#f1f5f9' }, horzLines: { color: '#f1f5f9' } },
      rightPriceScale: { borderColor: '#e2e8f0' },
      timeScale: { borderColor: '#e2e8f0' },
    });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
      linesRef.current = [];
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    linesRef.current.forEach((s) => chart.removeSeries(s));
    linesRef.current = series.map((spec, i) => {
      const s = chart.addSeries(LineSeries, {
        color: spec.color,
        lineWidth: (spec.width ?? 2) as 1 | 2 | 3 | 4,
        priceLineVisible: false,
        lastValueVisible: true,
        title: spec.label,
      });
      s.setData(spec.points.map((p) => ({ time: p.time, value: p.value })));
      if (zeroLine && i === 0) {
        s.createPriceLine({ price: 0, color: '#94a3b8', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
      }
      return s;
    });
    chart.timeScale().fitContent();
  }, [series, zeroLine]);

  return <div ref={containerRef} style={{ width: '100%', height }} />;
}
