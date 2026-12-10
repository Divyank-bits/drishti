/**
 * @file SummaryTable.tsx
 * @description Per-setup and combined statistics for the current filters and cost.
 */

import type { Stats, SummaryKey } from '../api/orb';
import { fmt, fmtPct, SETUP_COLOR, SETUP_LABEL, signClass } from './format';

interface Props {
  rows: { key: SummaryKey; stats: Stats }[];
}

export function StatsRow({ label, s, color }: { label: string; s: Stats; color?: string }) {
  return (
    <tr>
      <td className="rowlabel">{color && <span className="dot" style={{ background: color }} />}{label}</td>
      <td>{s.trades}</td>
      <td>{fmtPct(s.winRate)}</td>
      <td className="muted">{s.winRateCI ? `${fmtPct(s.winRateCI.lower)}–${fmtPct(s.winRateCI.upper)}` : '—'}</td>
      <td className={signClass(s.grossPts)}>{fmt(s.grossPts)}</td>
      <td className={`strong ${signClass(s.netPts)}`}>{fmt(s.netPts)}</td>
      <td className={signClass(s.avgNetPts)}>{fmt(s.avgNetPts)}</td>
      <td className="pos">{fmt(s.avgWinPts)}</td>
      <td className="neg">{fmt(s.avgLossPts)}</td>
      <td className={s.profitFactor && s.profitFactor >= 1 ? 'pos' : s.profitFactor ? 'neg' : ''}>{fmt(s.profitFactor, 2)}</td>
      <td className={signClass(s.expectancyR)}>{fmt(s.expectancyR, 2)}</td>
      <td>{fmt(s.maxDrawdownPts)}</td>
      <td>{s.maxConsecLosses ?? '—'}</td>
    </tr>
  );
}

export const STATS_HEADER = (
  <tr>
    <th></th><th>Trades</th><th>Win %</th><th>Win % 95% CI</th><th>Gross pts</th><th>Net pts</th>
    <th>Avg</th><th>Avg win</th><th>Avg loss</th><th>PF</th><th>Exp R</th><th>Max DD</th><th>Max L streak</th>
  </tr>
);

export function SummaryTable({ rows }: Props) {
  return (
    <div className="card">
      <div className="card-title">Summary <span className="muted">(net of cost; win = net &gt; 0)</span></div>
      <div className="table-wrap">
        <table className="stats">
          <thead>{STATS_HEADER}</thead>
          <tbody>
            {rows.map(({ key, stats }) => (
              <StatsRow key={key} label={SETUP_LABEL[key]} s={stats} color={SETUP_COLOR[key]} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
