import { Frame } from './Frame';
import { clamp, projection } from './math';
export { Sparkline } from './Sparkline';
export { TimeLines } from './TimeLines';
export { FlowDiagram } from './FlowDiagram';
export type { Series } from './lines';

function short(text: string, width: number) {
  const n = Math.max(1, Math.floor(width / 7));
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
}
export function Gauge({ title, percent }: { title: string; percent: number }) {
  const [status, label] =
    percent >= 90 ? ['crit', '✕ Critical'] : percent >= 70 ? ['warn', '⚠ High usage'] : ['good', '✓ Within limit'];
  const value = Number(percent.toFixed(1)) + '%';
  return (
    <Frame
      title={title + ' · ' + value + ' · ' + label}
      columns={['Limit', 'Used', 'Status']}
      rows={[[title, value, label]]}
      height={80}
    >
      {(w) => (
        <g data-index={0}>
          <rect width={w} height={80} fill="transparent" />
          <circle cx={40} cy={40} r={32} strokeWidth={7} stroke="var(--grid)" fill="none" />
          <circle
            cx={40}
            cy={40}
            r={32}
            strokeWidth={7}
            stroke={'var(--' + status + ')'}
            fill="none"
            pathLength={100}
            strokeDasharray={clamp(percent, 0, 100) + ' 100'}
            transform="rotate(-90 40 40)"
          />
          <text x={40} y={44} textAnchor="middle" className="direct">
            {value}
          </text>
          <text x={88} y={34}>
            {short(title, w - 92)}
          </text>
          <text x={88} y={54} className="direct">
            {label}
          </text>
        </g>
      )}
    </Frame>
  );
}
const blues = ['#0d2240', '#123a6b', '#1757ac', '#2672cf', '#338ced', '#6fb0f5'];
export function Heatmap({
  title,
  rows,
  columns,
  values,
}: {
  title: string;
  rows: string[];
  columns: string[];
  values: number[][];
}) {
  const max = Math.max(1, ...values.flat());
  const cells = rows.flatMap((name, r) => columns.map((label, c) => [name, label, values[r]?.[c] ?? '—']));
  return (
    <Frame
      title={title}
      columns={['Row', 'Column', 'Value']}
      rows={cells}
      height={rows.length * 22 + 24}
      caption={
        <div className="legend">
          Fewer{' '}
          {blues.map((b) => (
            <i key={b} style={{ background: b }} />
          ))}{' '}
          More
        </div>
      }
    >
      {(w) => {
        const cw = (w - 48) / columns.length;
        return (
          <>
            {rows.map((name, r) => (
              <g key={r}>
                <text y={r * 22 + 14}>{short(name, 44)}</text>
                {columns.map((_, c) => (
                  <rect
                    key={c}
                    data-index={r * columns.length + c}
                    x={48 + c * cw}
                    y={r * 22}
                    rx={2}
                    width={Math.max(1, cw - 2)}
                    height={20}
                    fill={
                      values[r]?.[c] == null
                        ? 'var(--grid)'
                        : blues[Math.min(5, Math.floor(clamp(values[r][c] / max) * 6))]
                    }
                  />
                ))}
              </g>
            ))}
            {columns.map(
              (label, c) =>
                c % Math.ceil(48 / cw) === 0 &&
                w - (48 + c * cw) >= 35 && (
                  <text key={c} x={48 + c * cw} y={rows.length * 22 + 15}>
                    {short(label, 35)}
                  </text>
                ),
            )}
          </>
        );
      }}
    </Frame>
  );
}
export function UptimeStrip({ title, intervals }: { title: string; intervals: { label: string; ok: boolean }[] }) {
  const states = [
    { name: '✓ Healthy', color: 'var(--good)' },
    { name: '▲ Needs attention', color: 'var(--warn)' },
  ];
  return (
    <Frame
      title={title}
      columns={['Interval', 'Status']}
      legend={states}
      rows={intervals.map((i) => [i.label, states[i.ok ? 0 : 1].name])}
      height={28}
    >
      {(w) =>
        intervals.map(({ ok }, i) => {
          const size = w / intervals.length;
          return (
            <g key={i} data-index={i}>
              <rect
                x={size * i}
                width={Math.max(1, size - 1)}
                y={ok ? 6 : 0}
                height={ok ? 20 : 26}
                rx={2}
                fill={states[ok ? 0 : 1].color}
              />
              {!ok && <path d={`M${size * i} 10l${size / 2} -6l${size / 2} 6Z`} fill="var(--bg)" />}
            </g>
          );
        })
      }
    </Frame>
  );
}
export function PotBar({
  title,
  spent,
  cap,
  elapsed,
}: {
  title: string;
  spent: number;
  cap: number;
  elapsed: number;
}) {
  const { projected, used, marker } = projection(spent, cap, elapsed);
  const estimate = projected === null ? 'Unavailable' : '$' + projected.toFixed(2);
  const status =
    spent >= cap
      ? '✕ Cap reached'
      : projected !== null && projected >= cap
        ? '⚠ Projected to reach cap'
        : '✓ Within cap';
  return (
    <Frame
      title={title}
      columns={['Spent', 'Cap', 'Projected', 'Status']}
      rows={[[spent, cap, estimate, status]]}
      height={26}
      caption={
        <div>
          {status} · ${spent.toFixed(2)} of ${cap.toFixed(2)} · Projected {estimate}
        </div>
      }
    >
      {(w) => (
        <g data-index={0}>
          <rect width={w} y={6} height={14} rx={4} fill="var(--grid)" />
          <rect width={w * used} y={6} height={14} rx={4} fill="var(--s-paid)" />
          {marker !== null && (
            <line
              x1={1 + (w - 2) * marker}
              x2={1 + (w - 2) * marker}
              y1={0}
              y2={26}
              stroke="var(--fg)"
              strokeDasharray="4 2"
              strokeWidth={2}
            />
          )}
        </g>
      )}
    </Frame>
  );
}
