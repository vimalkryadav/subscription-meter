import { useEffect, useMemo, useRef, useState } from 'react';
import { categories, Code, count, date, duration, LazyDetails, Loading, money, Notice, options, pretty, Segments, Select, text, useMutation, useResource } from './ui';
import type { Row } from './ui';
import { api, getSession } from '../shared/api';
import { captureMessages, outcome } from './search';
import { requestMessages, responseMessage, streamedMessage, type Message } from './transcript';

const tabs = [['summary', 'Summary'], ['input', 'Conversation'], ['output', 'Response'], ['events', 'Events'], ['headers', 'Headers'], ['value', 'Usage & category']] as const;
type Tab = typeof tabs[number][0];

/** Side panel for one request. The list stays usable beside it, so it is not a modal dialog. */
export default function RequestDetail({ id, onClose, previous, next, tab, setTab }: { id: string; onClose: () => void; previous?: () => void; next?: () => void; tab: string; setTab: (tab: Tab) => void }) {
  const request = useResource<Row>('/admin/request-search/' + encodeURIComponent(id) + '/summary');
  const [exporting, setExporting] = useState(false), [exportError, setExportError] = useState('');
  const exportActive = useRef(false), exportAbort = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0), panel = useRef<HTMLElement>(null);
  useEffect(() => () => exportAbort.current?.abort(), []);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // An open dropdown handles its own Escape first.
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    addEventListener('keydown', key); return () => removeEventListener('keydown', key);
  }, [onClose]);
  async function download() {
    if (exportActive.current) return;
    exportActive.current = true; setExporting(true); setExportError('');
    const controller = new AbortController(); exportAbort.current = controller;
    try {
      await getSession(controller.signal);
      if (controller.signal.aborted) return;
      const link = document.createElement('a');
      link.href = '/admin/requests/' + encodeURIComponent(id) + '/export';
      link.download = 'request-' + id + '.json';
      document.body.append(link); link.click(); link.remove();
    } catch (failure) { if (!controller.signal.aborted) setExportError(failure instanceof Error ? failure.message : 'Download could not start. Try again.'); }
    finally { exportActive.current = false; setExporting(false); }
  }
  const data = request.data, key = id + ':' + revision;
  return <aside className="rq-drawer" ref={panel} tabIndex={-1} aria-busy={request.loading} aria-label={'Request detail ' + id}>
    <header>
      <div className="cu-bar"><h2>Request detail</h2>
        <button className="sm" disabled={!previous} onClick={previous} aria-label="Newer request">↑</button>
        <button className="sm" disabled={!next} onClick={next} aria-label="Older request">↓</button>
        <button className="sm" onClick={() => { request.refresh(); setRevision(value => value + 1); }} disabled={request.loading}>Refresh detail</button>
        <button className="sm" disabled={exporting || !data} onClick={download}>{exporting ? 'Loading…' : 'Download JSON'}</button>
        <button className="sm rq-close" onClick={onClose} aria-label="Close detail">✕</button></div>
      <p className="cu-mono">{id}</p>
      {data && <p className="rq-headline"><Outcome row={data} /> <strong>{text(data.name)}</strong> <span className="cu-muted">{text(data.model)} · {date(data.started_at)}</span></p>}
      <Segments label="Request detail sections" values={tabs.map(([value, label]) => ({ value: value as string, label }))} value={tab} onChange={value => setTab(value as Tab)} />
    </header>
    <div className="rq-body">
      <Notice error>{request.error || exportError}</Notice>
      {request.loading ? <Loading /> : data && <>
        {Boolean(data.error_type || data.error_message) && <Notice error>{text(data.error_type)}{data.error_message ? ': ' + text(data.error_message) : ''}</Notice>}
        {data.capture_status !== 'available' && <Notice>{captureMessages[String(data.capture_status)] || 'Capture status unavailable'}</Notice>}
        {tab === 'summary' && <Summary data={data} />}
        {(tab === 'input' || tab === 'output' || tab === 'headers') && <CaptureContent key={key + tab} id={id} section={tab} startedAt={data.capture_version} eventCount={Number(data.event_count) || 0} />}
        {tab === 'events' && <Events key={key} id={id} eventCount={data.event_count} />}
        {tab === 'value' && <RequestValue key={key} id={id} />}
      </>}
    </div>
  </aside>;
}

export function Outcome({ row }: { row: Row }) {
  const { tone, icon } = outcome(String(row.state));
  return <span className={'pill ' + tone}><span aria-hidden="true">{icon}</span> {text(row.status_code)} · {text(row.state).replaceAll('_', ' ')}</span>;
}

function Summary({ data }: { data: Row }) {
  const total = Number(data.duration_ms) || 0, first = Math.min(total, Number(data.first_byte_ms) || 0);
  const tokens = [['Input', data.input_tokens], ['Cache read', data.cache_read_input_tokens], ['Cache write', data.cache_creation_input_tokens], ['Output', data.output_tokens]] as const;
  const sum = tokens.reduce((all, [, value]) => all + (Number(value) || 0), 0);
  const fields = [
    ['Routed model', text(data.served_model)], ['Account', [data.provider, data.upstream_account].filter(Boolean).join(' / ') || '—'],
    ['Client', text(data.client_family).replaceAll('_', ' ')], ['Key prefix', text(data.member_key_prefix)],
    ['Upstream request ID', text(data.upstream_request_id)], ['Session', text(data.client_session_id)],
  ];
  return <>
    <section className="rq-block"><h3>Time <span>{duration(data.duration_ms)}</span></h3>
      {total > 0 && <div className="rq-split" aria-hidden="true"><i style={{ flexGrow: first, background: '#d29922' }} /><i style={{ flexGrow: total - first, background: 'var(--accent)' }} /></div>}
      <dl className="rq-legend"><div><dt><i style={{ background: '#d29922' }} />First response byte</dt><dd>{duration(data.first_byte_ms)}</dd></div><div><dt><i style={{ background: 'var(--accent)' }} />Receiving the answer</dt><dd>{data.first_byte_ms == null || data.duration_ms == null ? '—' : duration(total - first)}</dd></div></dl></section>
    <section className="rq-block"><h3>Tokens <span>{count(sum)}</span></h3>
      {sum > 0 && <div className="rq-split" aria-hidden="true">{tokens.map(([label, value], i) => <i key={label} className={'rq-t' + i} style={{ flexGrow: Number(value) || 0 }} />)}</div>}
      <dl className="rq-legend">{tokens.map(([label, value], i) => <div key={label}><dt><i className={'rq-t' + i} />{label}</dt><dd>{count(value)}</dd></div>)}</dl>
      {data.usage_seen === false && <p className="cu-muted">The provider reported no usage, so these zeros mean unknown.</p>}</section>
    <dl className="cu-request-facts">{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <LazyDetails summary="All request metadata">{() => <Code value={data} />}</LazyDetails></>;
}

const SHOWN = 12, CLIP = 3000;
function Bubble({ message }: { message: Message }) {
  return <article className={'rq-message ' + (['user', 'assistant', 'error'].includes(message.role) ? message.role : 'quiet')}><h4>{message.role}</h4>
    {message.parts.map((part, i) => part.kind === 'text' ? <Clipped key={i} value={part.text} />
      : <LazyDetails key={i} summary={part.title || part.kind}>{() => <pre>{part.text}</pre>}</LazyDetails>)}
    {!message.parts.length && <p className="cu-muted">Empty message</p>}</article>;
}
function Clipped({ value }: { value: string }) {
  const [full, setFull] = useState(false), long = value.length > CLIP;
  return <div className="rq-text">{long && !full ? value.slice(0, CLIP) + '…' : value}{long && <> <button className="cu-link" onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show all ' + count(value.length) + ' characters'}</button></>}</div>;
}
/** The newest messages explain a request; earlier history loads on demand so long sessions open quickly. */
function Conversation({ messages }: { messages: Message[] }) {
  const [shown, setShown] = useState(SHOWN), start = Math.max(0, messages.length - shown);
  return <>{start > 0 && <button onClick={() => setShown(shown + 50)}>Show {Math.min(50, start)} earlier messages ({count(start)} hidden)</button>}
    {messages.slice(start).map((message, i) => <Bubble key={start + i} message={message} />)}</>;
}

function CaptureContent({ id, section, startedAt, eventCount }: { id: string; section: 'input' | 'output' | 'headers'; startedAt: unknown; eventCount: number }) {
  const capturedAt = typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt)) ? startedAt : null;
  const [raw, setRaw] = useState(false);
  const resource = useResource<{ body: string | null; requestHeaders: string | null; responseHeaders: string | null }>(capturedAt
    ? '/admin/request-search/' + encodeURIComponent(id) + '/content?' + new URLSearchParams({ startedAt: capturedAt, section }) : null);
  const body = resource.data?.body;
  const input = useMemo(() => section === 'input' ? requestMessages(body) : null, [section, body]);
  const output = useMemo(() => section === 'output' ? responseMessage(body) : null, [section, body]);
  const readable = input || output;
  return <div aria-busy={resource.loading}>
    <Notice error>{resource.error}</Notice>
    {!capturedAt ? <Notice>No retained capture version is available. Refresh the detail if capture is still pending.</Notice> : resource.loading ? <Loading /> : resource.data && (section === 'headers'
      ? <><h3>Request</h3><Code text={pretty(resource.data.requestHeaders)} /><h3>Response</h3><Code text={pretty(resource.data.responseHeaders)} /></>
      : section === 'output' && !body && eventCount > 0 ? <Streamed id={id} />
      : <>{readable && <Segments label="Format" value={raw ? 'raw' : 'readable'} onChange={value => setRaw(value === 'raw')} values={[{ value: 'readable', label: 'Readable' }, { value: 'raw', label: 'Raw JSON' }]} />}
        {!readable || raw ? <Code value={body} /> : input ? <>
          <p className="cu-muted">{count(input.messages.length)} {input.messages.length === 1 ? 'message' : 'messages'}{input.tools.length ? ' · ' + input.tools.length + ' tools available' : ''}</p>
          {input.tools.length > 0 && <LazyDetails summary="Tools offered to the model">{() => <p>{input.tools.join(', ')}</p>}</LazyDetails>}
          <Conversation messages={input.messages} /></> : <Bubble message={output!} />}</>)}
    {resource.error && <p className="cu-muted">This capture may have expired or changed. Refresh detail to load its current summary.</p>}
  </div>;
}
const BATCH = 5;
/** Joins stored stream events back into the answer, a few pages at a time. */
function Streamed({ id }: { id: string }) {
  const [events, setEvents] = useState<Row[]>([]), [wanted, setWanted] = useState(1), [state, setState] = useState<'loading' | 'more' | 'done'>('loading'), [error, setError] = useState('');
  const loaded = useRef<Row[]>([]);
  useEffect(() => {
    const controller = new AbortController(); setState('loading'); setError('');
    void (async () => {
      try {
        for (let page = 0; page < BATCH; page++) {
          const rows = await api<Row[]>('/admin/requests/' + encodeURIComponent(id) + '/events?after=' + (loaded.current.at(-1)?.sequence ?? 0) + '&limit=100', { signal: controller.signal });
          if (controller.signal.aborted) return;
          loaded.current = [...loaded.current, ...rows];
          if (rows.length < 100) { setEvents(loaded.current); setState('done'); return; }
        }
        setEvents(loaded.current); setState('more');
      } catch (failure) { if (!controller.signal.aborted) { setEvents(loaded.current); setError(failure instanceof Error ? failure.message : 'Events could not load.'); setState('more'); } }
    })();
    return () => controller.abort();
  }, [id, wanted]);
  const message = useMemo(() => streamedMessage(events), [events]);
  return <><p className="cu-muted">Streamed answer, rebuilt from {count(events.length)} stored events. The Events tab has the originals.</p><Notice error>{error}</Notice>
    {message ? <Bubble message={message} /> : state === 'done' && <Notice>These events contain no readable answer. See the Events tab.</Notice>}
    {state === 'loading' ? <Loading /> : state === 'more' && <button onClick={() => setWanted(wanted + 1)}>Load more of the answer</button>}</>;
}
function Events({ id, eventCount }: { id: string; eventCount: unknown }) {
  const [pages, setPages] = useState([0]);
  const events = useResource<Row[]>('/admin/requests/' + encodeURIComponent(id) + '/events?after=' + pages.at(-1) + '&limit=100');
  const rows = events.data || [];
  return <><Notice error>{events.error}</Notice>{events.loading ? <Loading /> : events.data && <>
    <p className="cu-muted">{rows.length ? 'Sequences ' + text(rows[0].sequence) + '–' + text(rows.at(-1)?.sequence) : 'No events on this page. Non-streaming responses use Response.'} · {count(eventCount)} reported stored events</p>
    {rows.map(row => <LazyDetails key={text(row.sequence)} summary={<>#{text(row.sequence)} · {text(row.event_type)} · {duration(row.elapsed_ms)}{row.truncated ? ' · incomplete frame' : ''}</>}>{() => <Code value={row.event_data} />}</LazyDetails>)}
    <div className="cu-bar"><button disabled={pages.length === 1} onClick={() => setPages(current => current.slice(0, -1))}>Previous events</button><button disabled={rows.length < 100} onClick={() => setPages(current => [...current, Number(rows.at(-1)?.sequence)])}>Next events</button></div></>}</>;
}
function RequestValue({ id }: { id: string }) {
  const path = '/admin/requests/' + encodeURIComponent(id);
  const resource = useResource<{ estimate?: { knownSubtotalUsd?: number; status?: string }; classification?: { category?: string }; [key: string]: unknown }>(path + '/accounting');
  const change = useMutation(); const [category, setCategory] = useState(''); const [saved, setSaved] = useState(false);
  useEffect(() => { setCategory(resource.data?.classification?.category || 'unknown'); }, [resource.data]);
  return <><Notice error>{resource.error || change.error}</Notice>{resource.loading ? <Loading /> : resource.data && <><p>API-equivalent value: <strong>{money(resource.data?.estimate?.knownSubtotalUsd)}</strong> · {resource.data?.estimate?.status || 'unavailable'}. This is not a subscription charge.</p><LazyDetails summary="Value calculation details">{() => <Code value={resource.data} />}</LazyDetails>
    <Select label="Work category" value={category} onChange={value => { setCategory(value); setSaved(false); }} items={options(categories)} />
    <div className="cu-bar"><button disabled={change.busy || !resource.data} onClick={async () => { try { await change.run(path + '/classification', 'PATCH', { category }); setSaved(true); resource.refresh(); } catch { /* hook displays error */ } }}>Save manual category</button>{saved && <span role="status">Category saved.</span>}</div><p className="cu-muted">Categories describe request content, not productivity or effort. Manual changes are audited.</p></>}</>;
}
