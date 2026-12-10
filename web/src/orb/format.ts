/**
 * @file format.ts
 * @description Number formatting, setup colours and plain-language day-outcome text for the ORB UI.
 */

import type { SetupConfig, SetupId, SummaryKey } from '../api/orb';

export const SETUP_IDS: SetupId[] = ['A', 'B', 'C'];

export const SETUP_LABEL: Record<SummaryKey, string> = {
  A: 'A · 60-min breakout',
  B: 'B · 30-min retest',
  C: 'C · 5-min reversal',
  combined: 'Combined',
};

export const SETUP_COLOR: Record<SummaryKey, string> = {
  A: '#2563eb',
  B: '#7c3aed',
  C: '#d97706',
  combined: '#0f172a',
};

export const WEEKDAY_CHIPS: { label: string; days: number[] }[] = [
  { label: 'Mon', days: [1] },
  { label: 'Tue', days: [2] },
  { label: 'Wed', days: [3] },
  { label: 'Thu', days: [4] },
  { label: 'Fri', days: [5] },
  { label: 'Sat/Sun', days: [0, 6] },
];

export const fmt = (v: number | null | undefined, d = 1) =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d);

export const fmtPct = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`;

export const signClass = (v: number | null | undefined) =>
  v === null || v === undefined || v === 0 ? '' : v > 0 ? 'pos' : 'neg';

export const weekdayName = (date: string) =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${date}T00:00:00Z`).getUTCDay()];

/** Why a setup did not trade on a day, in words. */
export function explainOutcome(
  state: string,
  reason: string | null | undefined,
  cfg: SetupConfig | undefined,
  rangePct?: number | null,
): string {
  const range = rangePct !== null && rangePct !== undefined ? `${rangePct.toFixed(2)}%` : 'n/a';
  const key = reason ? `${state}:${reason}` : state;
  switch (key) {
    case 'FILTERED:RANGE_TOO_SMALL':
      return `Opening range ${range} is not above ${cfg?.rangeFilter?.pct}% — setup skipped for the day.`;
    case 'FILTERED:RANGE_TOO_LARGE':
      return `Opening range ${range} is above ${cfg?.rangeFilter?.pct}% — setup skipped for the day.`;
    case 'EXPIRED:NO_BREAKOUT':
      return `No 1-minute close outside the opening range early enough to fill before ${cfg?.entryCutoff}.`;
    case 'EXPIRED:NO_REVERSAL':
      return `Broke out, but no close beyond the opposite side early enough to fill before ${cfg?.entryCutoff}.`;
    case 'DONE_FOR_DAY:RETEST_WINDOW_EXPIRED':
      return `Breakout happened, but the retest close did not come within ${cfg?.retestWindowMin} minutes.`;
    case 'DONE_FOR_DAY:OPPOSITE_BREAK':
      return 'Price closed beyond the opposite boundary before the retest — B cancelled for the day.';
    case 'DONE_FOR_DAY:MAX_ENTRY_TIME':
      return `Retest would fill at or after the ${cfg?.entryCutoff} max entry time.`;
    case 'DONE_FOR_DAY:DAY_ENDED':
      return 'Data ended mid-sequence.';
    case 'DATA_GAP:NO_OPEN_CANDLE':
      return 'No 09:15 candle in the data — day not traded.';
    case 'DATA_GAP:OR_COVERAGE':
      return 'Too many opening-range candles missing from the data — day not traded.';
    case 'DATA_GAP:OR_INCOMPLETE':
      return 'Data ended before the opening range finished.';
    case 'DATA_GAP:SHORT_SESSION':
      return 'Special short session (e.g. Muhurat / Saturday drill) — not traded.';
    case 'SIGNALLED:ENTRY_BEYOND_STOP':
    case 'ENTRY_BEYOND_STOP':
      return 'Signal fired, but the next candle opened beyond the stop level — trade skipped.';
    case 'SIGNALLED:NO_FILL_CANDLE':
    case 'NO_FILL_CANDLE':
      return 'Signal fired, but there was no next candle to fill on — trade skipped.';
    default:
      return reason ? `${state} (${reason})` : state;
  }
}

/** Short label for an outcome cell, e.g. 'No breakout'. */
export function shortOutcome(state: string, reason: string | null | undefined): string {
  const map: Record<string, string> = {
    RANGE_TOO_SMALL: 'Range too small',
    RANGE_TOO_LARGE: 'Range too large',
    NO_BREAKOUT: 'No breakout',
    NO_REVERSAL: 'No reversal',
    RETEST_WINDOW_EXPIRED: 'Retest window expired',
    OPPOSITE_BREAK: 'Opposite break',
    MAX_ENTRY_TIME: 'Past max entry time',
    DAY_ENDED: 'Data ended',
    NO_OPEN_CANDLE: 'Data gap',
    OR_COVERAGE: 'Data gap',
    OR_INCOMPLETE: 'Data gap',
    SHORT_SESSION: 'Short session',
    ENTRY_BEYOND_STOP: 'Fill beyond stop',
    NO_FILL_CANDLE: 'No fill candle',
  };
  return (reason && map[reason]) || state;
}
