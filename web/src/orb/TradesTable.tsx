/**
 * @file TradesTable.tsx
 * @description Sortable, paginated list of filtered trades (TanStack Table). Clicking a row
 *              opens it in the day replay.
 */

import { useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState,
} from '@tanstack/react-table';
import type { Trade } from '../api/orb';
import { fmt, SETUP_COLOR, signClass, weekdayName } from './format';

interface Props {
  trades: Trade[];
  onOpen: (t: Trade) => void;
}

const col = createColumnHelper<Trade>();
const time = (ts: string | null) => (ts ? ts.slice(11) : '—');

const columns = [
  col.accessor('date', { header: 'Date' }),
  col.accessor((t) => weekdayName(t.date), { id: 'weekday', header: 'Day' }),
  col.accessor('setup', {
    header: 'Setup',
    cell: (c) => <span className="badge" style={{ background: SETUP_COLOR[c.getValue()] }}>{c.getValue()}</span>,
  }),
  col.accessor('direction', {
    header: 'Dir',
    cell: (c) => <span className={c.getValue() === 'LONG' ? 'pos' : 'neg'}>{c.getValue() === 'LONG' ? 'Long' : 'Short'}</span>,
  }),
  col.accessor('rangePct', { header: 'OR %', cell: (c) => fmt(c.getValue(), 2) }),
  col.accessor((t) => time(t.signalTs), { id: 'signal', header: 'Signal' }),
  col.accessor((t) => time(t.entryTs), { id: 'entryT', header: 'Entry' }),
  col.accessor('entryPrice', { header: 'Entry px', cell: (c) => fmt(c.getValue(), 2) }),
  col.accessor((t) => time(t.exitTs), { id: 'exitT', header: 'Exit' }),
  col.accessor('exitPrice', { header: 'Exit px', cell: (c) => fmt(c.getValue(), 2) }),
  col.accessor('exitReason', { header: 'Exit reason' }),
  col.accessor('riskPts', { header: 'Risk', cell: (c) => fmt(c.getValue()) }),
  col.accessor('grossPts', { header: 'Gross', cell: (c) => <span className={signClass(c.getValue())}>{fmt(c.getValue())}</span> }),
  col.accessor('netPts', { header: 'Net', cell: (c) => <span className={`strong ${signClass(c.getValue())}`}>{fmt(c.getValue())}</span> }),
  col.accessor('r', { header: 'R', cell: (c) => <span className={signClass(c.getValue())}>{fmt(c.getValue(), 2)}</span> }),
];

export function TradesTable({ trades, onOpen }: Props) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'date', desc: true }]);
  const data = useMemo(() => trades, [trades]);
  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize: 50 } },
    autoResetPageIndex: true,
  });
  const { pageIndex } = table.getState().pagination;

  return (
    <div className="card">
      <div className="card-title">
        Trades <span className="muted">({trades.length}; click a row to replay the day)</span>
      </div>
      <div className="table-wrap">
        <table className="stats trades">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((h) => (
                  <th key={h.id} onClick={h.column.getToggleSortingHandler()} className="sortable">
                    {flexRender(h.column.columnDef.header, h.getContext())}
                    {{ asc: ' ▲', desc: ' ▼' }[h.column.getIsSorted() as string] ?? ''}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr key={row.id} className="clickable" onClick={() => onOpen(row.original)}>
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <button onClick={() => table.setPageIndex(0)} disabled={!table.getCanPreviousPage()}>«</button>
        <button onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>‹</button>
        <span>Page {pageIndex + 1} / {Math.max(1, table.getPageCount())}</span>
        <button onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>›</button>
        <button onClick={() => table.setPageIndex(table.getPageCount() - 1)} disabled={!table.getCanNextPage()}>»</button>
      </div>
    </div>
  );
}
