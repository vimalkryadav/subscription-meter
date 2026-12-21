import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const source = await readFile(new URL('../src/shared/connectors.ts', import.meta.url), 'utf8');
const { connectorCommands } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString('base64')}`);
const catalog = JSON.parse(await readFile(new URL('../../src/main/resources/connectors.json', import.meta.url), 'utf8'));
const select = (...ids) => ids.map(id => catalog.find(entry => entry.id === id));

test('Claude prompts for Google secrets only and Codex adds all servers before login', () => {
  const commands = connectorCommands(select('gmail', 'notion'), {});
  assert.equal(commands.claude, [
    "claude mcp add --scope user --transport http --client-id YOUR_CLIENT_ID --client-secret gmail 'https://gmailmcp.googleapis.com/mcp/v1'",
    "claude mcp add --scope user --transport http notion 'https://mcp.notion.com/mcp'",
  ].join('\n'));
  assert.equal(commands.codex, [
    "codex mcp add gmail --url 'https://gmailmcp.googleapis.com/mcp/v1'",
    "codex mcp add notion --url 'https://mcp.notion.com/mcp'",
    'codex mcp login gmail', 'codex mcp login notion',
  ].join('\n'));
  assert.equal(connectorCommands(catalog, {}).claude.match(/--client-secret/g).length, 6);
  assert.deepEqual(connectorCommands([], {}), { claude: '', codex: '' });
});

test('only catalog regions can change endpoints, preserving trailing slashes', () => {
  const entries = select('datadog', 'newrelic');
  const commands = connectorCommands(entries, { datadog: 'eu1', newrelic: 'jp' });
  for (const block of Object.values(commands)) {
    assert.ok(block.includes("'https://mcp.datadoghq.eu/v1/mcp'"));
    assert.ok(block.includes("'https://mcp.jp.newrelic.com/mcp/'"));
  }
  assert.ok(connectorCommands(entries, { datadog: 'https://example.org' }).claude.includes("'https://mcp.datadoghq.com/v1/mcp'"));
  for (const bad of [{ id: 'a;exit' }, { url: "https://example.org/';exit" }]) {
    assert.throws(() => connectorCommands([{ ...select('notion')[0], ...bad }], {}), /Invalid connector/);
  }
});
