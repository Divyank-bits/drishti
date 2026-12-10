/**
 * @file OrbApp.tsx
 * @description ORB backtest page: filters → summary → Overview / Trades / Day replay tabs.
 */

import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { fetchMeta, fetchResults, type Filters, type Meta, type SummaryKey, type Trade } from '../api/orb';
import { FilterBar } from './FilterBar';
import { SummaryTable } from './SummaryTable';
import { OverviewPanel } from './OverviewPanel';
import { TradesTable } from './TradesTable';
import { DayReplay, type ReplayTarget } from './DayReplay';
import { SETUP_IDS } from './format';
import { LivePaper } from './LivePaper';

type Tab = 'overview' | 'trades' | 'replay';

function defaultFilters(meta: Meta): Filters {
  return {
    symbol: meta.symbols[0]?.symbol ?? 'NIFTY',
    cost: meta.defaultCost,
    setups: [...SETUP_IDS],
    directions: ['LONG', 'SHORT'],
    from: '',
    to: '',
    weekdays: [0, 1, 2, 3, 4, 5, 6],
  };
}

function Page({ meta }: { meta: Meta }) {
  const [filters, setFilters] = useState<Filters>(() => defaultFilters(meta));
  const [tab, setTab] = useState<Tab>('overview');
  const [replay, setReplay] = useState<ReplayTarget | null>(null);

  const empty = !filters.setups.length || !filters.directions.length || !filters.weekdays.length;
  const q = useQuery({
    queryKey: ['orb-results', filters],
    queryFn: () => fetchResults(filters),
    placeholderData: keepPreviousData,
    enabled: !empty,
  });
  const res = q.data;

  const openTrade = (t: Trade) => {
    setReplay({ date: t.date, setup: t.setup });
    setTab('replay');
  };

  const summaryKeys: SummaryKey[] = res
    ? [...res.params.setups, ...(res.params.setups.length > 1 ? ['combined' as const] : [])]
    : [];

  return (
    <>
      <FilterBar meta={meta} filters={filters} onChange={setFilters} loading={q.isFetching} />
      <main className="content">
        {empty && <div className="card muted">Select at least one setup, direction and weekday.</div>}
        {q.isError && <div className="error">{(q.error as Error).message}</div>}
        {!empty && res && (
          <>
            <div className="period muted">
              {res.period
                ? `${res.period.from} → ${res.period.to} · ${res.period.tradingDays} trading days · cost ${res.params.cost} pts round trip · NIFTY spot 1m, fills at next candle open`
                : 'No trading days in this filter.'}
            </div>
            <SummaryTable rows={summaryKeys.map((k) => ({ key: k, stats: res.summary[k]! }))} />
            <div className="tabs">
              {([['overview', 'Equity & breakdowns'], ['trades', `Trades (${res.trades.length})`], ['replay', 'Day replay']] as [Tab, string][]).map(([id, label]) => (
                <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
              ))}
            </div>
            {tab === 'overview' && <OverviewPanel meta={meta} results={res} />}
            {tab === 'trades' && <TradesTable trades={res.trades} onOpen={openTrade} />}
            {tab === 'replay' && (
              <DayReplay meta={meta} symbol={filters.symbol} cost={filters.cost} days={res.days}
                target={replay} onTarget={setReplay} />
            )}
          </>
        )}
      </main>
    </>
  );
}

type View = 'backtest' | 'live';
const viewFromHash = (): View => (window.location.hash === '#live' ? 'live' : 'backtest');

export function OrbApp() {
  const meta = useQuery({ queryKey: ['orb-meta'], queryFn: fetchMeta });
  const [view, setView] = useState<View>(viewFromHash);
  useEffect(() => {
    const onHash = () => setView(viewFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return (
    <div className="app">
      <header className="topnav">
        <span className="brand">Drishti</span>
        <a href="/">Live Scan</a>
        <a href="/backtest">Backtest</a>
        <a href="/sync">⬇ Sync Data</a>
        <a href="/orb/" className="active">ORB Intraday</a>
        <span className="view-switch">
          <a href="#backtest" className={view === 'backtest' ? 'on' : ''}>Backtest</a>
          <a href="#live" className={view === 'live' ? 'on' : ''}>Live paper</a>
        </span>
        <span className="grow" />
        <span className="hint">NIFTY Opening Range Breakout · Phase 12</span>
      </header>
      {meta.isError && <div className="error">Cannot reach the API: {(meta.error as Error).message}</div>}
      {meta.data && view === 'backtest' && meta.data.symbols.length === 0 && (
        <div className="card">No 1-minute data yet. Run <code>npm run intraday:sync</code> and reload.</div>
      )}
      {meta.data && view === 'live' && <LivePaper meta={meta.data} />}
      {meta.data && view === 'backtest' && meta.data.symbols.length > 0 && <Page meta={meta.data} />}
    </div>
  );
}
