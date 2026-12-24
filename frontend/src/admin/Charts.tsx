import { TimeLines } from '../shared/charts/TimeLines';
import type { ComponentProps } from 'react';
export function Chart(props: ComponentProps<typeof TimeLines>) {
  return (
    <article className="cu-panel cu-chart">
      <h2>{props.title}</h2>
      {props.series.some((s) => s.points.some((p) => p.value !== null)) ? (
        <TimeLines {...props} />
      ) : (
        <p className="cu-empty">No observations in this window.</p>
      )}
    </article>
  );
}
