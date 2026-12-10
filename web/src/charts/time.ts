/**
 * @file time.ts
 * @description Converts IST wall-clock labels to Lightweight Charts times. The chart renders
 *              UTC, so encoding the IST label as if it were UTC shows IST on the axis.
 */

import type { UTCTimestamp } from 'lightweight-charts';

/** 'YYYY-MM-DD HH:MM' → UTCTimestamp that displays as that wall-clock time. */
export function tsToTime(ts: string): UTCTimestamp {
  const [d, t = '00:00'] = ts.split(' ');
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return (Date.UTC(y, m - 1, day, hh, mm) / 1000) as UTCTimestamp;
}
