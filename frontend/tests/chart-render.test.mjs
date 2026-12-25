import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

async function renderModule(t, entry) {
  // Compile TSX with the same JSX transform as the apps, without opening a dev server.
  const outDir = await mkdtemp(join(import.meta.dirname, '.chart-render-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    root: join(import.meta.dirname, '..'),
    build: { ssr: entry, outDir },
  });
  return import(pathToFileURL(join(outDir, bundle.output.find((chunk) => chunk.isEntry).fileName)));
}

test('Figure abbreviates counts and exposes the exact value without another tab stop', async (t) => {
  const { Figure } = await renderModule(t, 'src/shared/Figure.tsx');
  const render = value => renderToStaticMarkup(createElement(Figure, { value }));
  assert.equal(render(999), '<span>999</span>');
  for (const [value, label] of [[1234, '1.2K'], [3700000, '3.7M'], [1100000000, '1.1B'], [1e12, '1000B']]) {
    const html = render(value);
    assert.ok(html.includes('title="' + value.toLocaleString() + '"'));
    assert.ok(html.includes('aria-hidden="true">' + label + '<'));
    assert.ok(html.includes('class="sr-only">' + value.toLocaleString() + '<'));
    assert.doesNotMatch(html, /tabindex/);
  }
});

test('charts expose a data alternative before responsive measurement', async (t) => {
  const charts = await renderModule(t, 'src/shared/charts/index.tsx');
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

test('Requests renders the URL source and distinguishes broker costs from gateway estimates', async t => {
  globalThis.location = new URL('https://example.invalid/manage?rq_source=direct#/requests');
  t.after(() => { delete globalThis.location; });
  const { default: Explorer } = await renderModule(t, 'src/admin/RequestExplorer.tsx');
  const list = renderToStaticMarkup(createElement(Explorer));
  assert.match(list, /aria-label="Source"/);
  assert.match(list, /aria-pressed="true">Direct API/);
  assert.doesNotMatch(list, /Remove filter Source/); // the switch already shows it
  const { Summary } = await renderModule(t, 'src/admin/RequestDetail.tsx');
  const summary = path => renderToStaticMarkup(createElement(Summary, { data: { path, actual_cost_usd: 0.000123 } }));
  assert.match(summary('/api/v1/responses'), /Actual cost.*\$0\.000123.*Paid API.*Broker call ID/);
  assert.doesNotMatch(summary('/v1/messages'), /Actual cost|Broker call ID/);
});
