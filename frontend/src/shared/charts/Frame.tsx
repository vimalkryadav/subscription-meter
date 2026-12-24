import { useEffect, useRef, useState, type ReactNode, type PointerEvent } from 'react';
import './charts.css';
export const palette = [
  'var(--s-claude)',
  'var(--s-codex)',
  'var(--s-paid)',
  ...[4, 5, 6, 7, 8].map((i) => 'var(--s-' + i + ')'),
];
export type Item = { name: string; color?: string };
export function color(item: Item, i: number) {
  return item.color ?? palette[i % palette.length];
}
type Props = {
  title: string;
  columns: string[];
  rows: (string | number)[][];
  legend?: Item[];
  height: number;
  caption?: ReactNode;
  children: (width: number, index: number) => ReactNode;
};
export function Frame({ title, columns, rows, legend = [], height, caption, children }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(320),
    [focus, setFocus] = useState(-1);
  useEffect(() => {
    const node = svg.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (focus < 0) return;
    function outside(event: globalThis.PointerEvent) {
      if (!svg.current?.contains(event.target as Node)) setFocus(-1);
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [focus >= 0]);
  function inspect(e: PointerEvent<SVGSVGElement>) {
    const mark = (e.target as Element).closest('[data-index]');
    setFocus(mark ? Number(mark.getAttribute('data-index')) : -1);
  }
  return (
    <div className="chart">
      {legend.length > 1 && (
        <div className="legend">
          {legend.map((item, i) => (
            <span key={i}>
              <i style={{ background: color(item, i) }} />
              {item.name}
            </span>
          ))}
        </div>
      )}
      <svg
        role="img"
        aria-label={title}
        aria-description="Use left and right arrows to inspect data."
        ref={svg}
        tabIndex={0}
        viewBox={'0 0 ' + width + ' ' + height}
        height={height}
        width="100%"
        onPointerDown={inspect}
        onPointerMove={inspect}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setFocus(-1);
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) setFocus((i) => Math.max(0, i));
        }}
        onBlur={() => setFocus(-1)}
        onKeyDown={(e) => {
          const last = rows.length - 1;
          if (e.key === 'Escape') setFocus(-1);
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
            e.preventDefault();
            setFocus((i) =>
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? last
                  : Math.max(0, Math.min(last, i + (e.key === 'ArrowLeft' ? -1 : 1))),
            );
          }
        }}
      >
        {rows.length ? (
          children(width, focus)
        ) : (
          <text x={4} y={height / 2}>
            No observations
          </text>
        )}
      </svg>
      <div className="chart-tip" role="status">
        {rows[focus]?.map((cell, i) => (
          <span key={i}>
            {columns[i]}: {cell}
          </span>
        ))}
      </div>
      {caption}
      <DataTable title={title} columns={columns} rows={rows} />
    </div>
  );
}

export function DataTable({ title, columns, rows }: Pick<Props, 'title' | 'columns' | 'rows'>) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>View data</summary>
      {expanded && (
        <div role="region" tabIndex={0} aria-label={title + ' data'} className="chart-data">
          <table role="table">
            <thead role="rowgroup">
              <tr role="row">
                {columns.map((label, i) => (
                  <th role="columnheader" key={i} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody role="rowgroup">
              {rows.map((row, r) => (
                <tr role="row" key={r}>
                  {row.map((value, c) => (
                    <td role="cell" key={c} data-label={columns[c]}>
                      {value}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}
