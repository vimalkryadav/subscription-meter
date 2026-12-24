import { useState } from 'react';
import { ResponsiveContainer, Sankey } from 'recharts';
import { DataTable, palette } from './Frame';

type Item = { index: number; type: 'link' | 'node' };
type Node = { id: string; name: string };
type Props = {
  title: string;
  columns: { name: string; nodes: Node[] }[];
  links: { from: string; to: string; label: string }[];
};

export function FlowDiagram({ title, columns, links }: Props) {
  const [hover, setHover] = useState<Item>();
  const [selected, setSelected] = useState<Item>();
  const nodes = columns.flatMap((column, c) => column.nodes.map((node) => ({ ...node, c })));
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const edges = links.flatMap(({ from, to, label }) => {
    const source = index.get(from),
      target = index.get(to);
    if (source == null || target == null || nodes[source].c >= nodes[target].c) return [];
    return [{ source, target, label, value: 1, stroke: palette[nodes[source].c] }];
  });
  const active = hover ?? selected;
  const edge = active?.type === 'link' ? edges[active.index] : undefined;
  const detail = edge
    ? `${nodes[edge.source].name} → ${nodes[edge.target].name} · ${edge.label}`
    : active?.type === 'node' && nodes[active.index]?.name;
  const height = Math.max(3, ...columns.map((c) => c.nodes.length)) * 48;
  return (
    <div className="chart">
      {edges.length > 0 && (
        <div
          className="flow-scroll"
          role="region"
          aria-label={title}
          tabIndex={0}
          aria-keyshortcuts="ArrowUp ArrowDown Escape"
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const current = selected?.type === 'link' ? selected.index : step === 1 ? -1 : 0;
              setHover(undefined);
              setSelected({ index: (current + step + edges.length) % edges.length, type: 'link' });
            } else if (event.key === 'Escape') {
              setHover(undefined);
              setSelected(undefined);
            }
          }}
        >
          <div style={{ minWidth: columns.length * 180 }}>
            <div className="flow-head">
              {columns.map((c) => (
                <strong key={c.name}>{c.name}</strong>
              ))}
            </div>
            <ResponsiveContainer width="100%" height={height}>
              <Sankey
                align="left"
                onMouseEnter={(item, type) => setHover({ index: item.index, type })}
                onMouseLeave={() => setHover(undefined)}
                onClick={(item, type) => setSelected({ index: item.index, type })}
                data={{ nodes, links: edges }}
                nodePadding={26}
                nodeWidth={9}
                margin={{ top: 12, bottom: 12, left: 6, right: 6 }}
                link={{ strokeOpacity: 0.3 }}
                node={({ x, y, width, height, index }) => {
                  const n = nodes[index],
                    last = n.c === columns.length - 1;
                  return (
                    <g>
                      <rect x={x} y={y} width={width} height={height} fill={palette[n.c]} rx={2} />
                      <text
                        className="direct"
                        x={last ? x - 5 : x + width + 5}
                        y={y + height / 2 + 4}
                        textAnchor={last ? 'end' : 'start'}
                      >
                        {n.name.length > 18 ? n.name.slice(0, 17) + '…' : n.name}
                      </text>
                    </g>
                  );
                }}
              />
            </ResponsiveContainer>
          </div>
          <div role="status" className="flow-inspector">
            {detail ? <div className="chart-popup">{detail}</div> : 'Hover, tap or use ↑ and ↓ to inspect connections.'}
          </div>
        </div>
      )}
      <DataTable
        title={title}
        columns={['Source', 'Destination or node', 'Connection']}
        rows={[
          ...nodes.map((n) => [columns[n.c].name, n.name, '—']),
          ...edges.map((e) => [nodes[e.source].name, nodes[e.target].name, e.label]),
        ]}
      />
    </div>
  );
}
