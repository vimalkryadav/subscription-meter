import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
const source=await readFile(new URL('../src/admin/guide.ts',import.meta.url),'utf8');
const {guideSections,filterGuide}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'));
test('both guides have unique navigable sections and searchable procedures',async()=>{
 for(const name of ['admin','mcp']){
  const raw=await readFile(new URL('../../docs/'+name+'-guide.md',import.meta.url),'utf8');
  const sections=guideSections(raw);assert.ok(sections.length>=15);assert.equal(new Set(sections.map(s=>s.id)).size,sections.length);
  assert.ok(filterGuide(sections,'quota').length>0);assert.ok(filterGuide(sections,'CSRF').length>0);
  assert.equal(filterGuide(sections,'unfindable-quota-xyz').length,0);assert.equal(filterGuide(sections,'').length,sections.length);
 }
});

test('weekly quota labels remain distinct and Fable drilldowns preserve family scope',async()=>{
 const quota=await readFile(new URL('../src/admin/quota.ts',import.meta.url),'utf8');
 const {quotaLabel}=await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(quota)).toString('base64'));
 assert.equal(quotaLabel('seven_day'),'Weekly — all models');assert.equal(quotaLabel('seven_day_fable'),'Weekly — Fable');
 const {readFilters,searchParams}=await import('../src/admin/search.ts');
 const filters=readFilters('?rq_modelFamily=fable&rq_memberId=alice');assert.equal(filters.modelFamily,'fable');
 assert.equal(searchParams(filters,{from:'2026-11-01T00:00:00Z',to:'2026-11-08T00:00:00Z'}).get('modelFamily'),'fable');
});


test('Overview uses only a future all-models weekly reset', async () => {
 const quota = await readFile(new URL('../src/admin/quota.ts', import.meta.url), 'utf8');
 const {weeklyReset} = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(quota)).toString('base64'));
 const now = Date.parse('2026-12-01T12:00:00Z');
 const resetsAt = '2026-12-02T12:00:00Z';
 const others = [{bucket: 'five_hour', resetsAt}, {bucket: 'seven_day_fable', resetsAt}];
 assert.equal(weeklyReset(others, now), null);
 assert.equal(weeklyReset([...others, {bucket: 'seven_day', resetsAt}], now), resetsAt);
 for (const invalid of [null, 'invalid', '2026-12-01T12:00:00Z', '2026-11-30T12:00:00Z']) {
  assert.equal(weeklyReset([...others, {bucket: 'seven_day', resetsAt: invalid}], now), null);
 }
});

test('admin procedures and MCP reports remain searchable by chapter', async () => {
  for (const [book, query, chapter] of [
    ['admin', 'Codex rotate', 'routing-with-key-profiles'],
    ['admin', 'idle-account', 'session-and-weekly-limits'],
    ['admin', 'recover_workspace.sh', 'retention-backups-and-recovery'],
    ['admin', 'continuous backup', 'retention-backups-and-recovery'],
    ['mcp', 'get_broker_budget', 'reporting-and-inspection-tools'],
    ['mcp', 'list_profile_keys', 'reporting-and-inspection-tools'],
  ]) {
    const raw = await readFile(new URL('../../docs/' + book + '-guide.md', import.meta.url), 'utf8');
    assert.ok(filterGuide(guideSections(raw), query).some(section => section.id === chapter), query);
  }
});
