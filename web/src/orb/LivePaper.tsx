/**
 * @file LivePaper.tsx
 * @description Live paper-trading view for the ORB runner (orb-paper.js): runner/feed health,
 *              today's live 1m chart with the selected setup's overlay, setup states and open P&L,
 *              the day's event journal, end-of-day reconcile, and the forward-test history.
 */

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Meta, SetupId } from '../api/orb';
import { fetchPaperDay, fetchPaperHistory, fetchPaperStatus, type PaperEvent, type PaperSetupState, type PaperStatus } from '../api/paper';
import { CandleChart } from '../charts/CandleChart';
import { LineChart } from '../charts/LineChart';
import type { Candle } from '../charts/types';
import { buildOverlay } from './overlay';
import { SummaryTable } from './SummaryTable';
import { explainOutcome, fmt, SETUP_COLOR, SETUP_IDS, SETUP_LABEL, signClass } from './format';

const hhmm = (ts: string | null | undefined) => (ts ? ts.slice(11, 16) : '—');

function exitRuleText(s: PaperStatus['exitConfig'][SetupId]) {
  if (!s) return 'OR stop on close / 15:29';
  if (s.rule === 'GIVEBACK') return `give back ${(s.givebackPct ?? 0) * 100}% after +${s.activatePct}% · OR stop · 15:29`;
  return s.rule;
}

function stateText(rec: PaperSetupState, cfg: Meta['setups'][SetupId]): string {
  const range = rec.orHigh != null && rec.orLow != null ? `${fmt(rec.orHigh, 2)} / ${fmt(rec.orLow, 2)}` : '';
  switch (rec.state) {
    case 'WAITING_OR':
      return `Building the opening range (09:15–${cfg.orEnd}).`;
    case 'ARMED':
      return `Armed: waiting for a 1-minute close outside ${range}, filled before ${cfg.entryCutoff}.`;
    case 'BROKEN_OUT':
      return rec.setup === 'B'
        ? `Broke ${rec.breakoutSide === 'UP' ? 'above' : 'below'} at ${hhmm(rec.breakoutTs)}; waiting for a close back inside.`
        : `Broke ${rec.breakoutSide === 'UP' ? 'above' : 'below'} at ${hhmm(rec.breakoutTs)}; waiting for a close beyond the opposite side.`;
    case 'PULLED_BACK':
      return `Pulled back inside at ${hhmm(rec.pullbackTs)}; waiting for a retest close beyond the same side (≤ ${cfg.retestWindowMin} min after the breakout).`;
    case 'SIGNALLED':
      if (rec.skipped) return explainOutcome('SIGNALLED', rec.skipped, cfg, rec.rangePct);
      return rec.trade ? '' : 'Signalled: filling at the next minute’s open.';
    default:
      return explainOutcome(rec.state, rec.reason, cfg, rec.rangePct);
  }
}

function eventText(e: PaperEvent): string {
  const t = e.trade as PaperSetupState['trade'] | undefined;
  switch (e.type) {
    case 'SETUP_STATE': return `${e.from} → ${e.to}${e.reason ? ` (${e.reason})` : ''}`;
    case 'SIGNAL': return `${e.direction} signal on close ${fmt(e.close as number, 2)} · stop ${fmt(e.stopLevel as number, 2)}`;
    case 'ENTRY': return t ? `${t.direction} filled @ ${fmt(t.entryPrice, 2)} · risk ${fmt(t.riskPts)} pts` : 'entry';
    case 'SKIPPED': return `signal not filled: ${e.reason}`;
    case 'EXIT_PENDING': return `${e.reason} on close — exits at next open`;
    case 'EXIT': return t ? `${t.exitReason} @ ${fmt(t.exitPrice, 2)} · net ${fmt(t.netPts)} pts (${fmt(t.r, 2)}R)` : 'exit';
    case 'BREAKER': return `breaker (log-only): ${e.message}`;
    case 'FEED_STALE': return `no ticks for ${e.seconds}s`;
    case 'RECONCILED': return e.ok ? 'reconciled ✓' : 'reconciled — differences found';
    default: return e.type;
  }
}

function Health({ ps }: { ps: PaperStatus }) {
  const s = ps.status;
  const f = s?.feed;
  const age = f?.lastTickAt ? Math.max(0, Math.round((Date.now() - f.lastTickAt) / 1000)) : null;
  const pill = (ok: boolean | null, text: string) => (
    <span className={`pill ${ok === null ? '' : ok ? 'ok' : 'bad'}`}>{text}</span>
  );
  return (
    <div className="card live-health">
      {pill(ps.online, ps.online ? `Runner ${s?.phase.toLowerCase().replace(/_/g, ' ')}` : 'Runner offline')}
      {ps.online && f && pill(f.connected && !f.stale, f.stale ? 'Feed stale' : f.connected ? 'Feed connected' : 'Feed disconnected')}
      {ps.online && f?.marketStatus?.NSE_INDEX && <span className="muted">NSE index: {f.marketStatus.NSE_INDEX.replace(/_/g, ' ').toLowerCase()}</span>}
      {ps.online && f?.ltp != null && <span className="ltp">NIFTY {fmt(f.ltp, 2)}</span>}
      {ps.online && f && <span className="muted">{f.ticks} ticks{age !== null ? ` · last ${age}s ago` : ''}</span>}
      {ps.online && s && s.backfilledMinutes > 0 && <span className="muted">{s.backfilledMinutes} min backfilled</span>}
      {ps.online && s?.dirty && pill(false, 'Recovering gap')}
      <span className="grow" />
      <span className="muted small">{ps.version} · cost {ps.costPoints} pts</span>
      {!ps.online && <span className="muted small">Start it with <code>npm run orb:paper</code></span>}
    </div>
  );
}

export function LivePaper({ meta }: { meta: Meta }) {
  const [date, setDate] = useState<string | null>(null);
  const [setup, setSetup] = useState<SetupId>('A');

  const status = useQuery({ queryKey: ['paper-status'], queryFn: fetchPaperStatus, refetchInterval: 2000 });
  const today = status.data?.today ?? null;
  const cur = date ?? today;
  const liveToday = !!status.data?.online && cur === today && status.data?.status?.date === today;

  const day = useQuery({
    queryKey: ['paper-day', cur],
    queryFn: () => fetchPaperDay(cur!),
    enabled: !!cur,
    refetchInterval: liveToday ? 3000 : false,
  });
  const history = useQuery({ queryKey: ['paper-history'], queryFn: fetchPaperHistory, refetchInterval: 15000 });

  const runner = status.data?.status;
  const setups: Partial<Record<SetupId, PaperSetupState>> = useMemo(() => {
    if (liveToday && runner) return Object.fromEntries(runner.setups.map((s) => [s.setup, s]));
    return day.data?.setups ?? {};
  }, [liveToday, runner, day.data]);

  const candles: Candle[] = useMemo(() => {
    const base = (day.data?.candles ?? []).map(({ ts, open, high, low, close }) => ({ ts, open, high, low, close }));
    const bar = liveToday ? runner?.currentBar : null;
    if (bar && (!base.length || bar.ts > base[base.length - 1].ts)) base.push({ ts: bar.ts, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    return base;
  }, [day.data, liveToday, runner?.currentBar]);

  const rec = setups[setup];
  const cfg = meta.setups[setup];
  const overlay = useMemo(() => (rec && cfg && candles.length && cur
    ? buildOverlay({ ...rec, date: cur, trade: rec.trade }, cfg.orEnd, candles[candles.length - 1].ts)
    : { markers: [], priceLines: [], boxes: [], levels: [] }), [rec, cfg, candles, cur]);

  const dates = useMemo(() => {
    const set = new Set((history.data?.days ?? []).map((d) => d.date));
    if (today) set.add(today);
    return [...set].sort().reverse();
  }, [history.data, today]);

  if (status.isError) return <div className="error">{(status.error as Error).message}</div>;
  if (!status.data || !cur) return <div className="card muted">Loading…</div>;

  const events = (day.data?.events ?? []).slice().reverse();
  const recn = day.data?.reconcile;
  const hist = history.data;

  return (
    <main className="content">
      <Health ps={status.data} />

      <div className="replay">
        <div className="card replay-main">
          <div className="replay-bar">
            <select value={cur} onChange={(e) => setDate(e.target.value)}>
              {dates.map((d) => <option key={d} value={d}>{d}{d === today ? ' (today)' : ''}</option>)}
            </select>
            {liveToday && <span className="pill ok">live</span>}
            <span className="grow" />
            <div className="seg">
              {SETUP_IDS.map((id) => (
                <button key={id} className={setup === id ? 'on' : ''}
                  style={setup === id ? { background: SETUP_COLOR[id], borderColor: SETUP_COLOR[id] } : undefined}
                  onClick={() => setSetup(id)}>Setup {id}</button>
              ))}
            </div>
          </div>
          {candles.length
            ? <CandleChart candles={candles} {...overlay} height={500} />
            : <div className="chart-placeholder">{liveToday ? 'Waiting for the 09:15 open…' : `No live candles recorded for ${cur}.`}</div>}
          <div className="muted small legend-note">
            Live 1m candles built from Upstox ticks (09:15:00–15:29:59 IST). Fills are the first tick of the next minute.
            {day.data && day.data.candles.some((c) => c.source === 'REST') && ' Some minutes were backfilled from Upstox REST after a feed gap.'}
          </div>
        </div>

        <div className="card replay-side">
          <div className="card-title">{cur} · paper</div>
          {SETUP_IDS.map((id) => {
            const r = setups[id];
            const t = r?.trade;
            const c = meta.setups[id];
            return (
              <div key={id} className={`live-setup ${setup === id ? 'active' : ''}`} onClick={() => setSetup(id)}>
                <div className="live-setup-head">
                  <span className="badge" style={{ background: SETUP_COLOR[id] }}>{id}</span>
                  <span className="strong">{SETUP_LABEL[id]}</span>
                  <span className="grow" />
                  {t && t.status !== 'CLOSED' && r?.openPts != null && <span className={`strong ${signClass(r.openPts)}`}>{r.openPts > 0 ? '+' : ''}{fmt(r.openPts)} open</span>}
                  {t && t.status === 'CLOSED' && <span className={`strong ${signClass(t.netPts)}`}>{(t.netPts ?? 0) > 0 ? '+' : ''}{fmt(t.netPts)} net</span>}
                </div>
                <div className="muted small">Exit: {exitRuleText(status.data.exitConfig[id])}</div>
                {r && c && stateText(r, c) && <div className="small">{stateText(r, c)}</div>}
                {r?.orHigh != null && r.orLow != null && (
                  <div className="small muted">OR {fmt(r.orHigh, 2)} / {fmt(r.orLow, 2)}{r.rangePct != null ? ` · ${fmt(r.rangePct, 2)}%` : ''}</div>
                )}
                {t && (
                  <table className="kv"><tbody>
                    <tr><td>{t.direction}</td><td>signal {hhmm(t.signalTs)} · fill {hhmm(t.entryTs)} @ {fmt(t.entryPrice, 2)}</td></tr>
                    <tr><td>Stop</td><td>{fmt(t.stopLevel, 2)} · risk {fmt(t.riskPts)} pts{t.status === 'PENDING_EXIT' ? ' · exiting next open' : ''}</td></tr>
                    {t.exitTs && <tr><td>Exit</td><td>{t.exitReason} {hhmm(t.exitTs)} @ {fmt(t.exitPrice, 2)} · {fmt(t.r, 2)}R</td></tr>}
                    {t.recovered && <tr><td>Note</td><td>filled on a backfilled minute (feed gap)</td></tr>}
                  </tbody></table>
                )}
              </div>
            );
          })}

          {recn && (
            <>
              <div className="sub-title">End-of-day check {recn.ok ? <span className="pill ok">match</span> : <span className="pill bad">differences</span>}</div>
              <pre className="recon">{recn.summary}</pre>
            </>
          )}
        </div>
      </div>

      <div className="card">
        <div className="card-title">Event journal · {cur}</div>
        {events.length === 0 ? <div className="muted small">No events yet.</div> : (
          <table className="grid"><tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td className="muted">{hhmm(e.ts)}</td>
                <td>{e.setup ? <span className="badge" style={{ background: SETUP_COLOR[e.setup] }}>{e.setup}</span> : ''}</td>
                <td className="strong">{e.type.replace(/_/g, ' ').toLowerCase()}</td>
                <td>{eventText(e)}</td>
              </tr>
            ))}
          </tbody></table>
        )}
      </div>

      {hist && (
        <div className="card">
          <div className="card-title">Forward test {hist.version} · {hist.summary.combined.trades} closed trades</div>
          <SummaryTable rows={[...SETUP_IDS, 'combined' as const].map((k) => ({ key: k, stats: hist.summary[k] }))} />
          {hist.equity.length > 1 && (
            <LineChart height={220} series={[{ id: 'eq', label: 'Paper net points', color: SETUP_COLOR.combined, points: hist.equity }]} />
          )}
          {hist.days.length > 0 && (
            <table className="grid"><thead><tr><th>Date</th><th>Trades</th><th>Net pts</th><th>Check</th></tr></thead><tbody>
              {hist.days.map((d) => (
                <tr key={d.date} className="clickable" onClick={() => setDate(d.date)}>
                  <td>{d.date}</td>
                  <td>{d.trades}{d.open ? ` (${d.open} open)` : ''}</td>
                  <td className={signClass(d.netPts)}>{fmt(d.netPts)}</td>
                  <td>{d.reconcileOk === null ? '—' : d.reconcileOk ? '✓' : '✗'}</td>
                </tr>
              ))}
            </tbody></table>
          )}
        </div>
      )}
    </main>
  );
}
