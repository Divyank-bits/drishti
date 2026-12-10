/**
 * @file paper.ts
 * @description Types and fetchers for the live paper runner API (api/orb-paper-routes.js).
 */

import type { Candle, LinePoint } from '../charts/types';
import type { Direction, SetupId, Stats } from './orb';

export interface PaperTrade {
  setup: SetupId;
  date: string;
  direction: Direction;
  orHigh: number;
  orLow: number;
  rangePct: number | null;
  dayOpen: number | null;
  breakoutTs: string | null;
  pullbackTs: string | null;
  signalTs: string;
  entryTs: string;
  entryPrice: number;
  stopLevel: number;
  riskPts: number;
  stopSignalTs: string | null;
  exitTs: string | null;
  exitPrice: number | null;
  exitReason: string | null;
  grossPts?: number;
  netPts?: number;
  r?: number;
  status: 'OPEN' | 'PENDING_EXIT' | 'CLOSED';
  recovered?: boolean;
  signalClose?: number | null;
}

export interface PaperSetupState {
  setup: SetupId;
  state: string;
  reason: string | null;
  dayOpen: number | null;
  orHigh: number | null;
  orLow: number | null;
  rangePct: number | null;
  orCandles: number;
  breakoutTs: string | null;
  breakoutSide: 'UP' | 'DOWN' | null;
  pullbackTs: string | null;
  skipped?: string | null;
  signal?: { direction: Direction; stopLevel: number; signalTs: string } | null;
  signalClose?: number | null;
  trade: PaperTrade | null;
  openPts?: number | null;
}

export interface RunnerStatus {
  version: string;
  symbol: string;
  date: string | null;
  phase: string;
  pid: number;
  updatedAt: string;
  savedAt: string;
  feed: {
    connected: boolean;
    stale: boolean;
    lastTickAt: number | null;
    lastTickTs: number | null;
    ltp: number | null;
    ticks: number;
    marketStatus: Record<string, string> | null;
    exchangeBar: (Candle & { label: string }) | null;
  } | null;
  currentBar: (Candle & { ticks: number; partial: boolean }) | null;
  candles: number;
  backfilledMinutes: number;
  dirty: boolean;
  setups: PaperSetupState[];
}

export interface PaperStatus {
  version: string;
  today: string;
  online: boolean;
  costPoints: number;
  exitConfig: Record<SetupId, { rule: string; activatePct?: number; givebackPct?: number } | null>;
  status: RunnerStatus | null;
}

export interface PaperEvent {
  id: number;
  type: string;
  setup: SetupId | null;
  ts: string | null;
  createdAt: string;
  [k: string]: unknown;
}

export interface ReconcileTradeRow {
  setup: SetupId;
  match: boolean;
  diffs: string[];
  paper: PaperTrade | null;
  backtest: PaperTrade | null;
}

export interface Reconcile {
  date: string;
  ok: boolean;
  summary: string;
  candles: { officialMinutes: number; matched: number; mismatched: unknown[]; missingLive: string[]; restMinutes: number; maxAbsDiff: number };
  trades: ReconcileTradeRow[];
  createdAt: string;
}

export interface PaperDay {
  date: string;
  version: string;
  symbol: string;
  candles: (Candle & { source: 'WS' | 'REST'; partial: boolean; ticks: number })[];
  setups: Partial<Record<SetupId, PaperSetupState & { date: string }>>;
  events: PaperEvent[];
  reconcile: Reconcile | null;
}

export interface PaperHistory {
  version: string;
  summary: Record<SetupId | 'combined', Stats>;
  equity: LinePoint[];
  days: { date: string; trades: number; netPts: number; open: number; reconcileOk: boolean | null }[];
  trades: PaperTrade[];
  reconciles: { date: string; ok: boolean; summary: string }[];
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
  return body as T;
}

export const fetchPaperStatus = () => getJson<PaperStatus>('/api/orb/paper/status');
export const fetchPaperDay = (date: string) => getJson<PaperDay>(`/api/orb/paper/day?${new URLSearchParams({ date })}`);
export const fetchPaperHistory = () => getJson<PaperHistory>('/api/orb/paper/history');
