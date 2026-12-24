import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

test('charts expose a data alternative before responsive measurement', async (t) => {
  // Compile TSX with the same JSX transform as the apps, without opening a dev server.
  const outDir = await mkdtemp(join(import.meta.dirname, '.chart-render-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    root: join(import.meta.dirname, '..'),
    build: { ssr: 'src/shared/charts/index.tsx', outDir },
  });
  const charts = await import(pathToFileURL(join(outDir, bundle.output.find((chunk) => chunk.isEntry).fileName)));
  const items = [
    { name: 'Claude', value: 4 },
    { name: 'Codex', value: 8 },
  ];
  const series = items.map(({ name, value }) => ({
    name,
    points: [
      { time: 0, value },
      { time: 1000, value: null },
    ],
  }));
  const plot = { series, from: 0, to: 2000, stepSeconds: 1 };
  const examples = {
    TimeLines: plot,
    Gauge: { percent: 91 },
    Sparkline: { values: [8] },
    Heatmap: { rows: ['Mon'], columns: ['10:00'], values: [[0]] },
    UptimeStrip: { intervals: [{ label: 'Today', ok: false }] },
    PotBar: { spent: 4, cap: 0, elapsed: 0 },
    FlowDiagram: {
      columns: [
        { name: 'Keys', nodes: [{ id: 'a', name: 'A' }] },
        { name: 'Profiles', nodes: [{ id: 'b', name: 'B' }] },
      ],
      links: [{ from: 'a', to: 'b', label: 'Default' }],
    },
  };
  for (const [title, props] of Object.entries(examples)) {
    const html = renderToStaticMarkup(createElement(charts[title], { title, ...props }));
    if (props.links) {
      assert.match(html, /role="region" aria-label="FlowDiagram" tabindex="0"/);
      assert.match(html, /aria-keyshortcuts="ArrowUp ArrowDown Escape"/);
      assert.match(html, /role="status"[^>]*>Hover, tap or use ↑ and ↓ to inspect connections/);
    }
    if (props.series || props.links) {
      assert.match(html, /recharts-responsive-container/);
      assert.match(html, /<summary>View data<\/summary>/);
      continue;
    }
    assert.match(html, /<svg[^>]+role="img"[^>]+aria-label="[^"]+"[^>]+tabindex="0"/, title);
    assert.match(html, /<summary>View data<\/summary>/, title);
    assert.match(html, /data-index="0"/, title);
    assert.doesNotMatch(html, /NaN|Infinity|undefined/, title);
  }
});
