/**
 * @file OverviewPanel.tsx
 * @description Equity curves, breakdown tables and day-outcome counts for the current filters.
 */

import { useMemo, useState } from 'react';
import type { Meta, Results, SetupId, Stats, SummaryKey } from '../api/orb';
import { LineChart } from '../charts/LineChart';
import type { LineSeriesSpec } from '../charts/types';
import { SETUP_COLOR, SETUP_LABEL, explainOutcome, shortOutcome } from './format';
import { STATS_HEADER, StatsRow } from './SummaryTable';

interface Props {
  meta: Meta;
  results: Results;
}

const WEEKDAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function BreakdownTable({ title, groups, order }: { title: string; groups: Record<string, Stats>; order?: string[] }) {
  const keys = Object.keys(groups).sort((a, b) =>
    order ? order.indexOf(a) - order.indexOf(b) : a < b ? -1 : a > b ? 1 : 0);
  return (
    <div className="card">
      <div className="card-title">{title}</div>
      <div className="table-wrap">
        <table className="stats">
          <thead>{STATS_HEADER}</thead>
          <tbody>
            {keys.length === 0 && <tr><td colSpan={13} className="muted">No trades</td></tr>}
            {keys.map((k) => <StatsRow key={k} label={k} s={groups[k]} />)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function OverviewPanel({ meta, results }: Props) {
  const setups = results.params.setups;
  const keys: SummaryKey[] = [...setups, ...(setups.length > 1 ? ['combined' as const] : [])];
  const [hidden, setHidden] = useState<SummaryKey[]>([]);
  const [bdKey, setBdKey] = useState<SummaryKey>('combined');
  const activeBd: SummaryKey = keys.includes(bdKey) ? bdKey : keys[keys.length - 1];

  const series: LineSeriesSpec[] = useMemo(() => keys
    .filter((k) => !hidden.includes(k))
    .map((k) => ({
      id: k,
      label: k === 'combined' ? 'All' : k,
      color: SETUP_COLOR[k],
      width: k === 'combined' ? 3 : 2,
      points: results.equity[k] || [],
    })), [results, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  const bd = results.breakdowns[activeBd];

  return (
    <>
      <div className="card">
        <div className="card-title">
          Equity curve <span className="muted">(cumulative net points, summed per day)</span>
          <span className="legend">
            {keys.map((k) => (
              <label key={k} className="legend-item">
                <input type="checkbox" checked={!hidden.includes(k)}
                  onChange={() => setHidden((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]))} />
                <span className="dot" style={{ background: SETUP_COLOR[k] }} />{SETUP_LABEL[k]}
              </label>
            ))}
          </span>
        </div>
        <LineChart series={series} height={320} />
      </div>

      <div className="card">
        <div className="card-title">Day outcomes <span className="muted">(why each setup did or did not trade)</span></div>
        <div className="outcomes">
          {setups.map((id: SetupId) => {
            const counts = results.dayOutcomes[id] || {};
            return (
              <div key={id} className="outcome-col">
                <div className="outcome-head" style={{ color: SETUP_COLOR[id] }}>{SETUP_LABEL[id]}</div>
                {Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => {
                  const [state, reason] = k.includes(':') ? k.split(':') : [k, null];
                  return (
                    <div key={k} className="outcome-row" title={explainOutcome(state, reason, meta.setups[id])}>
                      <span>{state === 'SIGNALLED' && !reason ? 'Traded' : shortOutcome(state, reason)}</span>
                      <span className="muted">{n}</span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      <div className="bd-head">
        <span className="card-title">Breakdowns for</span>
        <div className="seg">
          {keys.map((k) => (
            <button key={k} className={activeBd === k ? 'on' : ''} onClick={() => setBdKey(k)}>
              {k === 'combined' ? 'Combined' : `Setup ${k}`}
            </button>
          ))}
        </div>
        <span className="muted small">Groups under ~30 trades are noise — treat them as hints to test on other data.</span>
      </div>
      {bd && (
        <div className="bd-grid">
          <BreakdownTable title="By direction" groups={bd.byDirection} />
          <BreakdownTable title="By year" groups={bd.byYear} />
          <BreakdownTable title="By weekday" groups={bd.byWeekday} order={WEEKDAY_ORDER} />
          <BreakdownTable title="By opening-range size" groups={bd.byRange} />
        </div>
      )}
    </>
  );
}
