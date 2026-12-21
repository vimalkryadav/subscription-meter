import type { Connector } from '../shared/connectors';
import { Heading, Loading, Notice, Table, useMutation, useResource } from './ui';

export default function Connectors() {
  const path = '/admin/api/connectors';
  const catalog = useResource<(Connector & { enabled: boolean })[]>(path);
  const mutation = useMutation();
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
    {catalog.data && <Table headings={['Connector', 'Category', 'Status', 'Enabled']} paginate={false}>
      {catalog.data.map(entry => <tr key={entry.id}>
        <td><a href={entry.docsUrl} target="_blank" rel="noreferrer">{entry.name}</a></td>
        <td>{entry.category}</td><td>{entry.status === 'beta' ? 'Beta' : 'GA'}</td>
        <td><input className="cu-connector-toggle" type="checkbox" aria-label={'Enable ' + entry.name} checked={entry.enabled} disabled={busy}
          onChange={event => void change(entry.id, event.target.checked)} /></td>
      </tr>)}
    </Table>}
  </>;
}
