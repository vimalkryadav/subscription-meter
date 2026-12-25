import { Figure } from '../shared/Figure';
import { Select } from '../shared/Select';
import { useEffect, useState } from 'react';
import { api } from '../shared/api';
import { connectorCommands, type Connector } from '../shared/connectors';

function Commands({ title, text }: { title: string; text: string }) {
  const [note, setNote] = useState('');
  async function copy() {
    try { await navigator.clipboard.writeText(text); setNote('Copied'); }
    catch { setNote('Select and copy the commands below.'); }
  }
  return <>
    <div className="row"><h3>{title}</h3><button className="secondary" onClick={copy} aria-label={'Copy ' + title + ' commands'}>Copy</button></div>
    <span role="status">{note}</span>
    <pre><code>{text}</code></pre>
  </>;
}

export default function Connectors({ revision }: { revision: number }) {
  const [catalog, setCatalog] = useState<Connector[]>();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [regions, setRegions] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setCatalog(undefined);
    api<Connector[]>('/portal/api/connectors', { signal: controller.signal })
      .then(entries => { if (!controller.signal.aborted) setCatalog(entries); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [revision]);

  const entries = catalog ?? [];
  const chosen = entries.filter(entry => selected.includes(entry.id));
  const all = chosen.length === entries.length;
  const commands = connectorCommands(chosen, regions);
  const google = entries.find(entry => entry.auth === 'oauth-own-google-client');
  return <section className="card member-overview connector-pack">
    <h2>Connectors</h2>
    <p>Connectors run on your machine. You sign in with your own accounts. The gateway never sees or stores those credentials.</p>
    {failed ? <p role="alert">Couldn’t load connectors. Use Refresh to try again.</p>
      : !catalog ? <p role="status">Loading connectors…</p>
      : !entries.length ? <p>No connectors are enabled.</p> : <>
      <label><input type="checkbox" checked={all} onChange={() => setSelected(all ? [] : entries.map(entry => entry.id))} />
        Select all (<Figure value={chosen.length} /> of <Figure value={entries.length} />)</label>
      {[...new Set(entries.map(entry => entry.category))].map(category => <section key={category}>
        <h3>{category}</h3>
        {google?.category === category && <p className="connector-help"><strong>Experimental per Google.</strong>{' '}
          <a href={google.docsUrl} target="_blank" rel="noreferrer">Create your own Google Cloud OAuth client</a>.
          For Claude Code, replace <code>YOUR_CLIENT_ID</code> after <code>--client-id</code> and enter the secret locally
          when <code>--client-secret</code> prompts you. Codex may require additional Google setup.</p>}
        {entries.filter(entry => entry.category === category).map(entry => <div className="connector-option" key={entry.id}>
          <label><input type="checkbox" checked={selected.includes(entry.id)}
            onChange={event => setSelected(event.target.checked ? [...selected, entry.id] : selected.filter(id => id !== entry.id))} />
            <span><strong>{entry.name}</strong> {entry.status === 'beta' && <span className="pill">beta</span>}
              <small className="muted">{entry.description}</small></span>
          </label>
          {entry.regions && <Select label={entry.name + ' region'} value={regions[entry.id] ?? entry.regions.find(r => r.default)?.id ?? ''}
            onChange={region => setRegions({ ...regions, [entry.id]: region })}
            items={entry.regions.map(region => ({ value: region.id, label: region.label }))} />}
        </div>)}
      </section>)}
      <h2>Setup commands</h2>
      {!chosen.length ? <p>Select connectors above to generate commands.</p> : <>
        {chosen.some(entry => entry.auth === 'oauth-own-google-client') &&
          <p className="connector-help">Replace <code>YOUR_CLIENT_ID</code> first. Run Google commands one at a time so you can enter each secret at the prompt.</p>}
        <Commands key={commands.claude} title="Claude Code" text={commands.claude} />
        <p>Run <code>/mcp</code> inside Claude Code to sign in to each one.</p>
        <Commands key={commands.codex} title="Codex" text={commands.codex} />
      </>}
    </>}
  </section>;
}
