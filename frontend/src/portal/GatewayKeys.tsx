import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../shared/api';

interface GatewayKey {
  rpm: number; concurrency: number; unlimited: boolean;
  id: string; label: string; keyPrefix: string; preferredDeployment: string | null; active: boolean; legacy: boolean;
}
interface DeploymentChoice { id: string; name: string }
interface KeyUsage { gatewayKeyId: string | null; requests: number }
interface KeyList { keys: GatewayKey[]; deployments: DeploymentChoice[]; usage: KeyUsage[] }
interface IssuedKey { gatewayKey: GatewayKey; key: string }
type Edit = { key?: GatewayKey; label: string; preference: string };
type Confirmation = { key: GatewayKey; action: 'rotate' | 'revoke' };

const endpoint = '/portal/api/gateway-keys';
const limit = 5;
const keyPath = (key: GatewayKey) => `${endpoint}/${encodeURIComponent(key.id)}`;
const message = (cause: unknown) => cause instanceof Error ? cause.message : 'The request failed. Try again.';

interface Props {
  legacyToken?: string;
  revision: number;
  onLegacyTokenChange: (value: string) => void;
  onBusyChange: (value: boolean) => void;
}

export default function GatewayKeys({ legacyToken, revision, onLegacyTokenChange, onBusyChange }: Props) {
  const [data, setData] = useState<KeyList | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [showLegacy, setShowLegacy] = useState(false);
  const secretHeading = useRef<HTMLHeadingElement>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const activeCount = data?.keys.filter(key => key.active).length ?? 0;
  const unattributed = data?.usage.find(row => row.gatewayKeyId === null)?.requests ?? 0;
  const locked = busy || loading || !!edit || !!confirm || !!issued;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    api<KeyList>(endpoint, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(cause => {
      if (!controller.signal.aborted) { setData(null); setError(message(cause)); }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, reload]);

  useEffect(() => { if (issued) secretHeading.current?.focus(); }, [issued]);
  useEffect(() => { if (confirm) confirmationHeading.current?.focus(); }, [confirm]);
  const editing = edit !== null;
  useEffect(() => { if (editing) labelInput.current?.focus(); }, [editing]);

  async function run(work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); onBusyChange(true); setError(''); setStatus('');
    try { await work(); }
    catch (cause) { setError(message(cause)); }
    finally { busyRef.current = false; setBusy(false); onBusyChange(false); }
  }

  function replaceKey(value: GatewayKey) {
    setData(current => current && { ...current, keys: current.keys.map(key => key.id === value.id ? value : key) });
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit) return;
    const body = JSON.stringify({ label: edit.label.trim(), preferredDeployment: edit.preference || null });
    void run(async () => {
      if (!edit.label.trim()) { setError('Enter a label for this key.'); return; }
      if (edit.key) {
        await api(keyPath(edit.key), { method: 'PATCH', body });
        replaceKey({ ...edit.key, label: edit.label.trim(), preferredDeployment: edit.preference || null });
        setStatus('Gateway key updated.');
      } else {
        let value: IssuedKey;
        try { value = await api<IssuedKey>(endpoint, { method: 'POST', body }); }
        catch (cause) {
          if (cause instanceof ApiError && cause.status === 409) setError('Couldn’t create a key. Refresh; you may already have five active keys.');
          else throw cause;
          return;
        }
        setData(current => current && { ...current, keys: [...current.keys, value.gatewayKey] });
        setIssued(value);
      }
      setEdit(null);
    });
  }

  function applyConfirmation() {
    if (!confirm) return;
    const { key, action } = confirm;
    void run(async () => {
      if (action === 'rotate') {
        const value = await api<IssuedKey>(`${keyPath(key)}/rotate`, { method: 'POST' });
        replaceKey(value.gatewayKey);
        setIssued(value);
        if (key.legacy) { onLegacyTokenChange(value.key); setShowLegacy(false); }
      } else {
        await api(keyPath(key), { method: 'DELETE' });
        replaceKey({ ...key, active: false });
        if (issued?.gatewayKey.id === key.id) setIssued(null);
        if (key.legacy) { onLegacyTokenChange(''); setShowLegacy(false); }
        setStatus('Gateway key revoked.');
      }
      setConfirm(null);
    });
  }

  async function copy(secret: string) {
    try { await navigator.clipboard.writeText(secret); setStatus('Key copied. Paste it at the setup command’s hidden prompt.'); }
    catch { setError('Copy is unavailable. Select and copy the key manually.'); }
  }

  return <section className="card gateway-keys" aria-labelledby="gateway-keys-title" aria-busy={busy || loading}>
    <div className="row"><h2 id="gateway-keys-title">Gateway keys</h2>{data && <span className="muted">{activeCount} of {limit} active</span>}</div>
    <p>Use a separate key for each device or project.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div role="status">{status && <p className="notice">{status}</p>}</div>
    {issued && <section className="token-reveal" aria-labelledby="new-key-title">
      <h3 ref={secretHeading} id="new-key-title" tabIndex={-1}>New key: {issued.gatewayKey.label}</h3>
      <p>{issued.gatewayKey.legacy ? 'Paste this key at the setup command’s hidden prompt.' : 'Copy and store this key securely. It won’t be shown again after you dismiss it or leave this page.'}</p>
      <pre tabIndex={0} aria-label="New gateway key">{issued.key}</pre>
      <div className="actions"><button type="button" onClick={() => copy(issued.key)}>Copy key</button><button type="button" className="secondary" onClick={() => setIssued(null)}>Done</button></div>
    </section>}
    {loading && <p role="status">Loading keys…</p>}
    {!loading && !data && <button className="secondary" type="button" onClick={() => setReload(count => count + 1)}>Retry loading keys</button>}
    {data && <>
      {data.keys.length === 0 && <p>No gateway keys yet.</p>}
      {data.keys.length > 0 && <div className="scroll" tabIndex={0} role="region" aria-label="Your gateway keys"><table role="table">
        <thead role="rowgroup"><tr role="row">{['Label', 'Key prefix', 'Request limits', 'Preferred deployment', 'Requests (30 days)', 'Actions'].map(label => <th scope="col" role="columnheader" key={label}>{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{data.keys.map(key => {
          const preferred = key.preferredDeployment;
          return <tr role="row" key={key.id}>
            <th scope="row" role="rowheader">{key.label}{key.legacy && <span className="muted"> · Original</span>}{!key.active && <span className="muted"> · Revoked</span>}</th>
            <td role="cell" data-label="Key prefix"><code>{key.keyPrefix || '—'}</code></td>
            <td role="cell" data-label="Request limits">{key.unlimited ? 'No limit' : `${key.rpm} RPM · ${key.concurrency} concurrent`}</td>
            <td role="cell" data-label="Preferred deployment">{preferred ? data.deployments.find(option => option.id === preferred)?.name ?? `${preferred} (unavailable)` : 'Default'}</td>
            <td role="cell" data-label="Requests (30 days)">{(data.usage.find(row => row.gatewayKeyId === key.id)?.requests ?? 0).toLocaleString()}</td>
            <td role="cell" className="gateway-key-actions">{key.active && <div className="actions">
              <button type="button" className="secondary" aria-label={`Edit ${key.label}`} disabled={locked} onClick={() => setEdit({ key, label: key.label, preference: preferred ?? '' })}>Edit</button>
              <button type="button" className="secondary" aria-label={`Rotate ${key.label}`} disabled={locked} onClick={() => setConfirm({ key, action: 'rotate' })}>Rotate</button>
              <button type="button" className="secondary" aria-label={`Revoke ${key.label}`} disabled={locked} onClick={() => setConfirm({ key, action: 'revoke' })}>Revoke</button>
            </div>}</td>
          </tr>;
        })}</tbody>
      </table></div>}
      {unattributed > 0 && <p className="muted">{unattributed.toLocaleString()} requests from the last 30 days were not attributed to a key.</p>}
      {data.keys.some(key => key.legacy && key.active) && (legacyToken ? <details className="token-reveal" open={showLegacy} onToggle={event => setShowLegacy(event.currentTarget.open)}>
        <summary>Show original key</summary>
        {showLegacy && <><p>Paste this key at the setup command’s hidden prompt. Keep it private.</p><pre tabIndex={0} aria-label="Original gateway key">{legacyToken}</pre><button type="button" onClick={() => copy(legacyToken)}>Copy original key</button></>}
      </details> : <p className="muted">Your original key can’t be revealed. Rotate it to get a replacement.</p>)}
      {activeCount < limit && !edit && !confirm && <button type="button" disabled={busy || loading || !!issued} onClick={() => setEdit({ label: '', preference: '' })}>Create key</button>}
      {activeCount >= limit && <p className="muted">Revoke an active key before creating another.</p>}
    </>}
    {edit && <form className="gateway-key-form" onSubmit={save}>
      <fieldset disabled={busy || loading}><legend>{edit.key ? 'Edit gateway key' : 'Create gateway key'}</legend>
        <label htmlFor="gateway-key-label">Label</label>
        <input ref={labelInput} id="gateway-key-label" placeholder="e.g. Work laptop" value={edit.label} maxLength={100} required onChange={event => setEdit({ ...edit, label: event.target.value })} />
        <label htmlFor="gateway-key-deployment">Preferred deployment</label>
        <select id="gateway-key-deployment" value={edit.preference} onChange={event => setEdit({ ...edit, preference: event.target.value })}>
          <option value="">Default routing</option>
          {edit.preference && !data?.deployments.some(choice => choice.id === edit.preference) && <option value={edit.preference} disabled>{edit.preference} (unavailable)</option>}
          {data?.deployments.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
        <p className="muted">A preference applies only within the routing policy’s eligible accounts. It won’t override reservations, quotas, or limits, or change a route with only one target.</p>
        <div className="actions"><button disabled={!!edit.preference && !data?.deployments.some(choice => choice.id === edit.preference)}>{edit.key ? 'Save changes' : 'Create key'}</button><button type="button" className="secondary" onClick={() => setEdit(null)}>Cancel</button></div>
      </fieldset>
    </form>}
    {confirm && <section className="token-reveal" aria-labelledby="gateway-key-confirm">
      <h3 id="gateway-key-confirm" ref={confirmationHeading} tabIndex={-1}>{confirm.action === 'rotate' ? 'Rotate' : 'Revoke'} {confirm.key.label}?</h3>
      <p>This key will stop working immediately. {confirm.action === 'rotate' ? 'Run setup with the replacement key on every device that uses it.' : 'Other keys will continue working.'}</p>
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={() => setConfirm(null)}>Cancel</button><button type="button" disabled={busy || loading} onClick={applyConfirmation}>{confirm.action === 'rotate' ? 'Rotate key' : 'Revoke key'}</button></div>
    </section>}
  </section>;
}
