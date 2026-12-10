/**
 * @file orb.ts
 * @description Types and fetchers for the /api/orb endpoints (api/orb-routes.js).
 */

import type { Candle, LinePoint } from '../charts/types';

export type SetupId = 'A' | 'B' | 'C';
export type Direction = 'LONG' | 'SHORT';

export interface SetupConfig {
  orStart: string;
  orEnd: string;
  rangeFilter: { op: 'GT' | 'LE'; pct: number } | null;
  entryCutoff: string;
  retestWindowMin?: number;
}

export interface Meta {
  symbols: { symbol: string; candles: number; first: string; last: string }[];
  setups: Record<SetupId, SetupConfig>;
  defaultCost: number;
  eodExit: string;
}

export interface Stats {
  trades: number;
  wins: number;
  winRate: number | null;
  winRateCI?: { lower: number; upper: number } | null;
  grossPts?: number;
  netPts?: number;
  avgNetPts?: number;
  avgWinPts?: number | null;
  avgLossPts?: number | null;
  profitFactor?: number | null;
  expectancyR?: number;
  maxDrawdownPts?: number;
  maxConsecLosses?: number;
  exitMix?: Record<string, number>;
}

export interface Breakdowns {
  byDirection: Record<string, Stats>;
  byYear: Record<string, Stats>;
  byWeekday: Record<string, Stats>;
  byRange: Record<string, Stats>;
}

export interface Trade {
  id: string;
  setup: SetupId;
  date: string;
  direction: Direction;
  orHigh: number;
  orLow: number;
  rangePct: number;
  dayOpen: number;
  breakoutTs: string | null;
  pullbackTs: string | null;
  signalTs: string;
  entryTs: string;
  entryPrice: number;
  stopLevel: number;
  riskPts: number;
  stopSignalTs: string | null;
  exitTs: string;
  exitPrice: number;
  exitReason: 'STOP' | 'EOD' | 'EOD_DATA_END';
  grossPts: number;
  netPts: number;
  r: number;
}

export type DayCell =
  | { tradeId: string; direction: Direction; netPts: number; exitReason: string }
  | { state: string; reason: string | null };

export interface DayRow {
  date: string;
  setups: Partial<Record<SetupId, DayCell>>;
}

export interface Filters {
  symbol: string;
  cost: number;
  setups: SetupId[];
  directions: Direction[];
  from: string;
  to: string;
  weekdays: number[];
}

export type SummaryKey = SetupId | 'combined';

export interface Results {
  params: Filters;
  period: { from: string; to: string; tradingDays: number } | null;
  summary: Partial<Record<SummaryKey, Stats>>;
  breakdowns: Partial<Record<SummaryKey, Breakdowns>>;
  equity: Partial<Record<SummaryKey, LinePoint[]>>;
  dayOutcomes: Partial<Record<SetupId, Record<string, number>>>;
  trades: Trade[];
  days: DayRow[];
}

export interface DaySetupRecord {
  date: string;
  setup: SetupId;
  state: string;
  reason: string | null;
  skipped?: string;
  dayOpen?: number | null;
  orHigh?: number | null;
  orLow?: number | null;
  rangePct?: number | null;
  orCandles?: number;
  breakoutTs?: string | null;
  breakoutSide?: 'UP' | 'DOWN' | null;
  pullbackTs?: string | null;
  trade: Trade | null;
}

export interface DayDetail {
  date: string;
  prevDate: string | null;
  nextDate: string | null;
  candles: Candle[];
  setups: Partial<Record<SetupId, DaySetupRecord>>;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
  return body as T;
}

export const fetchMeta = () => getJson<Meta>('/api/orb/meta');

export function fetchResults(f: Filters): Promise<Results> {
  const q = new URLSearchParams({
    symbol: f.symbol,
    cost: String(f.cost),
    setups: f.setups.join(','),
    directions: f.directions.join(','),
    weekdays: f.weekdays.join(','),
  });
  if (f.from) q.set('from', f.from);
  if (f.to) q.set('to', f.to);
  return getJson<Results>(`/api/orb/results?${q}`);
}

export const fetchDay = (symbol: string, date: string, cost: number) =>
  getJson<DayDetail>(`/api/orb/day?${new URLSearchParams({ symbol, date, cost: String(cost) })}`);
