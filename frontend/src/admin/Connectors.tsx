import { Figure } from '../shared/Figure';
import { useState } from 'react';
import './investigation.css';
import type { Connector } from '../shared/connectors';
import { Heading, Loading, Notice, useMutation, useResource } from './ui';

export default function Connectors() {
  const path = '/admin/api/connectors';
  const catalog = useResource<(Connector & { enabled: boolean })[]>(path);
  const mutation = useMutation();
  const [search, setSearch] = useState(''), shown = catalog.data?.filter(entry => (entry.name + ' ' + entry.category).toLowerCase().includes(search.toLowerCase())) ?? [];
  const busy = catalog.loading || mutation.busy;
  async function change(id: string, enabled: boolean) {
    try {
      await mutation.run(path + '/' + encodeURIComponent(id), 'PUT', { enabled });
      catalog.refresh();
    } catch { /* useMutation displays the error below. */ }
  }
  return <>
    <Heading title="Connectors" subtitle="Choose which setup commands members can see. Hiding a connector leaves existing local installations in place.">
      <button disabled={busy} onClick={catalog.refresh}>Refresh</button>
    </Heading>
    <Notice error>{mutation.error || catalog.error}</Notice>
    {catalog.loading && !catalog.data && <Loading />}
    {catalog.data && <><div className="cu-toolbar"><label className="cu-search-field">Find a connector<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name or category" /></label><span className="cu-muted"><Figure value={catalog.data.filter(entry => entry.enabled).length} /> of <Figure value={catalog.data.length} /> shown to members</span></div>
      {[...new Set(shown.map(entry => entry.category))].map(category => <section key={category}><h2 className="cu-group">{category}</h2><div className="cu-cards small">{shown.filter(entry => entry.category === category).map(entry => <article className={'cu-item' + (entry.enabled ? '' : ' off')} key={entry.id}>
        <div className="cu-split"><span><strong>{entry.name}</strong>{entry.status === 'beta' && <> <span className="cu-badge">Beta</span></>}</span><input className="cu-connector-toggle" type="checkbox" role="switch" aria-label={'Enable ' + entry.name} checked={entry.enabled} disabled={busy} onChange={event => void change(entry.id, event.target.checked)} /></div>
        <p className="cu-muted">{entry.description}</p><a href={entry.docsUrl} target="_blank" rel="noreferrer" aria-label={entry.name + ' documentation'}>Documentation ↗</a></article>)}</div></section>)}
      {!shown.length && <p className="cu-empty">No connectors match.</p>}</>}
  </>;
}
