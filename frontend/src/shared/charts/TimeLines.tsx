import { useEffect, useRef, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  usePlotArea,
  useXAxisScale,
  useYAxisScale,
} from 'recharts';
import { DataTable, palette } from './Frame';
import { displayRows, lineRows, type Aggregation, type LineRow, toggle, tooltipMode, tooltipValue, type Series } from './lines';

type Props = {
  title: string;
  series: Series[];
  from: number;
  to: number;
  stepSeconds: number;
  aggregation: Aggregation;
  format?: (v: number) => string;
};
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

const range = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function EndLabels({ data, series, visible }: { data: LineRow[]; series: Series[]; visible: number[] }) {
  const plot = usePlotArea(),
    x = useXAxisScale(),
    y = useYAxisScale();
  if (!plot || !x || !y) return null;
  const ends = visible
    .flatMap((i) => {
      const p = [...data].reverse().find((row) => row.values[i] !== null);
      if (!p) return [];
      const cx = x(p.time),
        cy = y(p.values[i]!);
      return cx == null || cy == null ? [] : [{ i, cx, cy }];
    })
    .sort((a, b) => a.cy - b.cy);
  let previous = plot.y - 16;
  const right = plot.x + plot.width;
  return (
    <g pointerEvents="none">
      {ends.map(({ i, cx, cy }, j) => {
        previous = Math.min(plot.y + plot.height - (ends.length - j - 1) * 16, Math.max(previous + 16, cy));
        const name = series[i].name;
        return (
          <g key={i}>
            <line x1={cx} y1={cy} x2={right + 8} y2={previous} stroke={palette[i]} strokeDasharray="2 3" />
            <text x={right + 11} y={previous + 4} className="direct">
              {name}
            </text>
          </g>
        );
      })}
    </g>
  );
}

export function TimeLines(props: Props) {
  if (props.series.length > 6) throw new RangeError('Pass at most six series to TimeLines');
  return <Plot key={JSON.stringify(props.series.map((s) => s.name))} {...props} />;
}

function Plot({ title, series, from, to, stepSeconds, aggregation, format }: Props) {
  const [width, setWidth] = useState(0);
  const [legend, setLegend] = useState<HTMLDivElement | null>(null);
  const [hidden, setHidden] = useState<number[]>([]);
  const [mode, setMode] = useState(tooltipMode('mouse', true));
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function pointer(e: PointerEvent) {
      if (e.pointerType !== 'touch') {
        setMode((current) => (current.trigger === 'click' ? tooltipMode('mouse', true) : current));
        return;
      }
      const bounds = container.current?.querySelector('.recharts-cartesian-grid')?.getBoundingClientRect();
      const inside =
        !!bounds &&
        container.current!.contains(e.target as Node) &&
        e.clientX >= bounds.left &&
        e.clientX <= bounds.right &&
        e.clientY >= bounds.top &&
        e.clientY <= bounds.bottom;
      setMode(tooltipMode(e.pointerType, inside));
    }
    document.addEventListener('pointerdown', pointer, true);
    return () => document.removeEventListener('pointerdown', pointer, true);
  }, []);
  const visible = series.map((_, i) => i).filter((i) => !hidden.includes(i));
  const rows = lineRows(series, stepSeconds);
  const multiple = series.length >= 2;
  // Reserve enough space for full names in the 11px chart font.
  const labelWidth = 20 + 12 * Math.max(0, ...series.map((s) => s.name.length));
  const direct = multiple && series.length <= 4 && width >= 560 && labelWidth <= width / 3;
  const right = direct ? labelWidth : 12;
  const data = displayRows(rows, stepSeconds, width - 48 - right, aggregation, to);
  const horizontal = stepSeconds >= 86400 || to - from > 86400000 + stepSeconds * 1000 ? day : clock;
  const timeLabel = (t: number) =>
    stepSeconds >= 86400 ? day.format(t) + ' UTC' : new Date(t).toLocaleString();

  return (
    <div
      className="chart"
      ref={container}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse' && mode.trigger === 'click') setMode(tooltipMode('mouse', true));
      }}
      onKeyDown={(e) => {
        if (e.key.startsWith('Arrow')) setMode(tooltipMode('keyboard', true));
      }}
    >
      {multiple && <div ref={setLegend} />}
      <ResponsiveContainer width="100%" height={260} minWidth={0} onResize={(w) => setWidth(w)}>
        <LineChart
          data={data}
          accessibilityLayer
          aria-label={title}
          margin={{ top: 12, right, bottom: 0, left: 0 }}
        >
          <CartesianGrid fill="transparent" vertical={false} stroke="var(--grid)" />
          <XAxis
            dataKey="time"
            type="number"
            domain={[from, to]}
            ticks={data.map((row) => row.time)}
            tickFormatter={(t) => horizontal.format(t)}
            minTickGap={22}
            tickLine={false}
            axisLine={{ stroke: 'var(--axis)' }}
          />
          <YAxis width={48} tickFormatter={(v) => compact.format(v)} tickLine={false} axisLine={false} />
          <Tooltip
            {...mode}
            isAnimationActive={false}
            filterNull={false}
            cursor={{ stroke: 'var(--fg-muted)', strokeDasharray: '3 3' }}
            content={({ active, payload }) => {
              const row = payload?.[0]?.payload;
              if (!active || !row) return null;
              return (
                <div className="chart-popup" role="status">
                  <strong>{row.end > row.time ? range.formatRange(row.time, row.end) : timeLabel(row.time)}</strong>
                  {visible.map((i) => (
                    <div key={i}>
                      {series[i].name}: {tooltipValue(row.values[i], format)}
                    </div>
                  ))}
                </div>
              );
            }}
          />
          {multiple && (
            <Legend
              portal={legend}
              verticalAlign="top"
              content={
                <SeriesLegend
                  series={series}
                  hidden={hidden}
                  onToggle={(i) => setHidden((h) => toggle(h, i, series.length))}
                />
              }
            />
          )}
          {visible.map((i) => (
            <Line
              key={i}
              name={series[i].name}
              dataKey={'values[' + i + ']'}
              stroke={palette[i]}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 5, stroke: 'var(--bg-subtle)', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          ))}
          {direct && <EndLabels data={data} visible={visible} series={series} />}
        </LineChart>
      </ResponsiveContainer>
      <DataTable
        title={title}
        columns={['Time', ...series.map((s) => s.name)]}
        rows={rows.map((r) => [timeLabel(r.time), ...r.values.map((v) => tooltipValue(v, format))])}
      />
    </div>
  );
}

function SeriesLegend({
  series,
  hidden,
  onToggle,
}: {
  series: Series[];
  hidden: number[];
  onToggle: (i: number) => void;
}) {
  return (
    <div className="legend">
      {series.map((s, i) => (
        <button key={i} type="button" aria-pressed={!hidden.includes(i)} onClick={() => onToggle(i)}>
          <i style={{ background: palette[i] }} />
          {s.name}
        </button>
      ))}
    </div>
  );
}
