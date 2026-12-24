import { ResponsiveContainer, Sankey, Tooltip } from 'recharts';
import { DataTable, palette } from './Frame';

type Node = { id: string; name: string };
type Props = {
  title: string;
  columns: { name: string; nodes: Node[] }[];
  links: { from: string; to: string; label: string }[];
};

export function FlowDiagram({ title, columns, links }: Props) {
  const nodes = columns.flatMap((column, c) => column.nodes.map((node) => ({ ...node, c })));
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const edges = links.flatMap(({ from, to, label }) => {
    const source = index.get(from),
      target = index.get(to);
    if (source == null || target == null || nodes[source].c >= nodes[target].c) return [];
    return [{ source, target, label, value: 1, stroke: palette[nodes[source].c] }];
  });
  const height = Math.max(3, ...columns.map((c) => c.nodes.length)) * 48;
  return (
    <div className="chart">
      {edges.length > 0 && (
        <div className="flow-scroll" tabIndex={0} role="region" aria-label={title}>
          <div style={{ minWidth: columns.length * 180 }}>
            <div className="flow-head">
              {columns.map((c) => (
                <strong key={c.name}>{c.name}</strong>
              ))}
            </div>
            <ResponsiveContainer width="100%" height={height}>
              <Sankey
                align="left"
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
              >
                <Tooltip
                  isAnimationActive={false}
                  content={({ active, payload }) => {
                    const entry = payload?.[0];
                    return active && entry ? (
                      <div role="status" className="chart-popup">
                        {entry.name} {entry.payload.payload?.label ?? entry.payload.label}
                      </div>
                    ) : null;
                  }}
                />
              </Sankey>
            </ResponsiveContainer>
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
