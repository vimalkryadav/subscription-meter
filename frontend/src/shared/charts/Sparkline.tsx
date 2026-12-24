import { Frame, palette } from './Frame';
import { scale } from './math';
export function Sparkline({
  title,
  values,
  color = palette[0],
}: {
  title: string;
  values: number[];
  color?: string;
}) {
  return (
    <Frame title={title} columns={['Sample', 'Value']} rows={values.map((v, i) => [i + 1, v])} height={32}>
      {(w, active) => {
        const x = scale(0, values.length - 1, 3, w - 3),
          y = scale(Math.min(...values), Math.max(...values), 28, 4);
        const i = values[active] == null ? values.length - 1 : active;
        return (
          <>
            <polyline
              points={values.map((v, j) => x(j) + ',' + y(v)).join(' ')}
              stroke={color}
              strokeWidth="2"
              fill="none"
            />
            <circle cx={x(i)} cy={y(values[i])} r="3" fill={color} />
            {values.map((_, j) => (
              <rect
                data-index={j}
                key={j}
                x={(j * w) / values.length}
                width={w / values.length}
                height={32}
                fill="transparent"
              />
            ))}
          </>
        );
      }}
    </Frame>
  );
}
