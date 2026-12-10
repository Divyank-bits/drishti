/**
 * @file OverlayPrimitive.ts
 * @description Series primitive that draws time-bounded boxes and horizontal segments
 *              (Lightweight Charts' built-in price lines always span the full width).
 */

import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import type { ChartBox, ChartLevel } from './types';
import { tsToTime } from './time';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

interface Px { x1: number; x2: number; y1: number; y2: number }

export class OverlayPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;
  private boxes: ChartBox[] = [];
  private levels: ChartLevel[] = [];

  private readonly view: IPrimitivePaneView = {
    zOrder: () => 'bottom',
    renderer: () => ({
      draw: () => {},
      drawBackground: (target: Target) => this.draw(target),
    }),
  };

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart as IChartApi;
    this.series = param.series as ISeriesApi<SeriesType>;
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  setData(boxes: ChartBox[], levels: ChartLevel[]): void {
    this.boxes = boxes;
    this.levels = levels;
    this.requestUpdate?.();
  }

  /** Pixel rectangle for a bar range and price range, or null when off-screen. */
  private toPx(fromTs: string, toTs: string, high: number, low: number): Px | null {
    if (!this.chart || !this.series) return null;
    const ts = this.chart.timeScale();
    const a = ts.timeToCoordinate(tsToTime(fromTs));
    const b = ts.timeToCoordinate(tsToTime(toTs));
    const yHigh = this.series.priceToCoordinate(high);
    const yLow = this.series.priceToCoordinate(low);
    if (a === null || b === null || yHigh === null || yLow === null) return null;
    const half = ts.options().barSpacing / 2;
    return { x1: a - half, x2: b + half, y1: yHigh, y2: yLow };
  }

  private draw(target: Target): void {
    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      for (const box of this.boxes) {
        const p = this.toPx(box.fromTs, box.toTs, box.high, box.low);
        if (!p) continue;
        const x = Math.round(p.x1 * hr), y = Math.round(p.y1 * vr);
        const w = Math.round((p.x2 - p.x1) * hr), h = Math.round((p.y2 - p.y1) * vr);
        ctx.fillStyle = box.fill;
        ctx.fillRect(x, y, w, h);
        if (box.border) {
          ctx.strokeStyle = box.border;
          ctx.lineWidth = Math.max(1, Math.round(hr));
          ctx.strokeRect(x, y, w, h);
        }
        if (box.label) {
          ctx.fillStyle = box.border || '#334155';
          ctx.font = `${Math.round(11 * vr)}px system-ui, sans-serif`;
          ctx.textBaseline = 'bottom';
          ctx.fillText(box.label, x + 4 * hr, y - 3 * vr);
        }
      }
      for (const lv of this.levels) {
        const p = this.toPx(lv.fromTs, lv.toTs, lv.price, lv.price);
        if (!p) continue;
        const y = Math.round(p.y1 * vr) + 0.5;
        ctx.strokeStyle = lv.color;
        ctx.lineWidth = Math.max(1, Math.round((lv.width ?? 1) * hr));
        ctx.setLineDash(lv.dashed ? [6 * hr, 4 * hr] : []);
        ctx.beginPath();
        ctx.moveTo(Math.round(p.x1 * hr), y);
        ctx.lineTo(Math.round(p.x2 * hr), y);
        ctx.stroke();
        ctx.setLineDash([]);
        if (lv.label) {
          ctx.fillStyle = lv.color;
          ctx.font = `${Math.round(11 * vr)}px system-ui, sans-serif`;
          ctx.textBaseline = 'bottom';
          ctx.fillText(lv.label, Math.round(p.x1 * hr) + 4 * hr, y - 2 * vr);
        }
      }
    });
  }
}
