/**
 * @file types.ts
 * @description Strategy-agnostic chart inputs. Times are IST wall-clock labels
 *              ('YYYY-MM-DD HH:MM' for intraday, 'YYYY-MM-DD' for daily series).
 */

export interface Candle {
  ts: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** A marker on a candle. 'above' / 'below' sit outside the bar; 'atPrice' pins it to `price`. */
export interface ChartMarker {
  ts: string;
  position: 'above' | 'below' | 'atPrice';
  price?: number;
  shape: 'arrowUp' | 'arrowDown' | 'circle' | 'square';
  color: string;
  text?: string;
}

/** Full-width horizontal line with a label on the price axis. */
export interface ChartPriceLine {
  price: number;
  color: string;
  title?: string;
  style?: 'solid' | 'dashed' | 'dotted';
  width?: number;
}

/** Shaded rectangle spanning [fromTs, toTs] (inclusive bars) and [low, high]. */
export interface ChartBox {
  fromTs: string;
  toTs: string;
  high: number;
  low: number;
  fill: string;
  border?: string;
  label?: string;
}

/** Horizontal segment at `price` between two bars. */
export interface ChartLevel {
  fromTs: string;
  toTs: string;
  price: number;
  color: string;
  dashed?: boolean;
  width?: number;
  label?: string;
}

export interface LinePoint {
  time: string;
  value: number;
}

export interface LineSeriesSpec {
  id: string;
  label: string;
  color: string;
  points: LinePoint[];
  width?: number;
}
