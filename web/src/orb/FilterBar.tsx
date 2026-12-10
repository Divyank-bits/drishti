/**
 * @file FilterBar.tsx
 * @description Cost, setup, direction, date-range and weekday controls. Every change
 *              re-queries /api/orb/results; the cost text box is debounced.
 */

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Direction, Filters, Meta, SetupId } from '../api/orb';
import { SETUP_COLOR, SETUP_IDS, WEEKDAY_CHIPS } from './format';

interface Props {
  meta: Meta;
  filters: Filters;
  onChange: Dispatch<SetStateAction<Filters>>;
  loading: boolean;
}

const COST_PRESETS = [0, 4, 8];

function toggle<T>(list: T[], items: T[]): T[] {
  const on = items.every((x) => list.includes(x));
  return on ? list.filter((x) => !items.includes(x)) : [...list, ...items.filter((x) => !list.includes(x))];
}

export function FilterBar({ meta, filters, onChange, loading }: Props) {
  const [costText, setCostText] = useState(String(filters.cost));
  // Functional updates, so two quick clicks never build on the same stale filter state
  const set = (patch: (f: Filters) => Partial<Filters>) => onChange((f) => ({ ...f, ...patch(f) }));

  useEffect(() => { setCostText(String(filters.cost)); }, [filters.cost]);
  useEffect(() => {
    const n = Number(costText);
    if (costText.trim() === '' || !Number.isFinite(n) || n < 0 || n > 200 || n === filters.cost) return;
    const id = setTimeout(() => onChange((f) => ({ ...f, cost: n })), 350);
    return () => clearTimeout(id);
  }, [costText]); // eslint-disable-line react-hooks/exhaustive-deps

  const sym = meta.symbols.find((s) => s.symbol === filters.symbol);
  const minDate = sym?.first.slice(0, 10);
  const maxDate = sym?.last.slice(0, 10);

  return (
    <div className="filter-bar">
      <div className="fgroup">
        <span className="flabel">Symbol</span>
        <select value={filters.symbol} onChange={(e) => { const v = e.target.value; set(() => ({ symbol: v })); }}>
          {meta.symbols.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol}</option>)}
        </select>
      </div>

      <div className="fgroup">
        <span className="flabel">Cost (pts round trip)</span>
        <div className="seg">
          {COST_PRESETS.map((c) => (
            <button key={c} className={filters.cost === c ? 'on' : ''} onClick={() => set(() => ({ cost: c }))}>{c}</button>
          ))}
        </div>
        <input
          className="num"
          type="number"
          min={0}
          max={200}
          step={0.5}
          value={costText}
          onChange={(e) => setCostText(e.target.value)}
          aria-label="Custom round-trip cost in points"
        />
      </div>

      <div className="fgroup">
        <span className="flabel">Setup</span>
        <div className="seg">
          {SETUP_IDS.map((id: SetupId) => (
            <button
              key={id}
              className={filters.setups.includes(id) ? 'on' : ''}
              style={filters.setups.includes(id) ? { background: SETUP_COLOR[id], borderColor: SETUP_COLOR[id] } : undefined}
              onClick={() => set((f) => ({ setups: toggle(f.setups, [id]).sort() as SetupId[] }))}
            >{id}</button>
          ))}
        </div>
      </div>

      <div className="fgroup">
        <span className="flabel">Direction</span>
        <div className="seg">
          {(['LONG', 'SHORT'] as Direction[]).map((d) => (
            <button key={d} className={filters.directions.includes(d) ? 'on' : ''}
              onClick={() => set((f) => ({ directions: toggle(f.directions, [d]) }))}>{d === 'LONG' ? 'Long' : 'Short'}</button>
          ))}
        </div>
      </div>

      <div className="fgroup">
        <span className="flabel">Dates</span>
        <input type="date" value={filters.from} min={minDate} max={maxDate} onChange={(e) => { const v = e.target.value; set(() => ({ from: v })); }} />
        <span className="dash">→</span>
        <input type="date" value={filters.to} min={minDate} max={maxDate} onChange={(e) => { const v = e.target.value; set(() => ({ to: v })); }} />
        {(filters.from || filters.to) && <button className="link" onClick={() => set(() => ({ from: '', to: '' }))}>all</button>}
      </div>

      <div className="fgroup">
        <span className="flabel">Weekdays</span>
        <div className="seg">
          {WEEKDAY_CHIPS.map((w) => (
            <button key={w.label} className={w.days.every((d) => filters.weekdays.includes(d)) ? 'on' : ''}
              onClick={() => set((f) => ({ weekdays: toggle(f.weekdays, w.days).sort() }))}>{w.label}</button>
          ))}
        </div>
      </div>

      <span className={`spinner ${loading ? 'show' : ''}`} aria-live="polite">{loading ? 'updating…' : ''}</span>
    </div>
  );
}
