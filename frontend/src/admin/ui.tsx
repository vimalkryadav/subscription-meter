import { whileIssuingKey } from '../shared/keyNavigation';
import {Box,BoxHeader,ResponsiveTable,EmptyState} from '../shared/design'
export {Stat,Segmented as Segments} from '../shared/design'
import { Children } from 'react';
import { Pagination, usePagination } from '../shared/Pagination';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, KeyboardEvent } from 'react';
import { api } from '../shared/api';
import { startResource } from './resource';

export type Row = Record<string, unknown>;
export const text = (value: unknown) => value == null ? '—' : String(value);
export const count = (value: unknown) => value == null ? '—' : new Intl.NumberFormat().format(Number(value));
export { date } from './format';
export const duration = (value: unknown) => value == null ? '—' : Number(value) >= 1000 ? (Number(value) / 1000).toFixed(2) + ' s' : Number(value).toFixed(0) + ' ms';
export const money = (value: unknown, currency = 'USD') => value == null ? 'Unpriced' : new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: 4 }).format(Number(value));
const PREVIEW_CHARS = 100_000, PARSE_LIMIT = 2_000_000;
const characters = new Intl.NumberFormat();
/** Formats off the click that opened it and previews big captures, so large requests never freeze the page. */
export function Code({ value, text: given }: { value?: unknown; text?: string }) {
  const [formatted, setFormatted] = useState<string | null>(null), [full, setFull] = useState(false);
  useEffect(() => {
    setFormatted(null); setFull(false);
    const timer = setTimeout(() => setFormatted(given ?? (typeof value === 'string' && value.length > PARSE_LIMIT ? value : pretty(value))), 0);
    return () => clearTimeout(timer);
  }, [value, given]);
  if (formatted === null) return <p className="cu-muted" role="status">Formatting…</p>;
  const long = formatted.length > PREVIEW_CHARS;
  return <><pre>{long && !full ? formatted.slice(0, PREVIEW_CHARS) : formatted}</pre>
    {long && <div className="cu-bar"><span className="cu-muted">{full ? 'Showing all ' + characters.format(formatted.length) + ' characters.' : 'Showing the first ' + characters.format(PREVIEW_CHARS) + ' of ' + characters.format(formatted.length) + ' characters.'}</span>
      <button className="sm" onClick={() => setFull(!full)}>{full ? 'Show less' : 'Show all'}</button></div>}</>;
}
/** A disclosure whose content is only built once it is opened. */
export function LazyDetails({ summary, children }: { summary: ReactNode; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>{summary}</summary>{open && children()}</details>;
}
export const pretty = (value: unknown): string => {
  if (value == null) return 'Not captured';
  if (typeof value === 'string') { try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; } }
  return JSON.stringify(value, null, 2);
};
export const categories = ['implementation', 'debugging', 'testing', 'refactoring', 'review', 'documentation', 'research', 'planning', 'operations', 'mixed', 'unknown'];
export const options = (values: string[]) => values.map(value => ({ value, label: value.replaceAll('_', ' ') }));
export const providers = [{ value: '', label: 'All providers' }, { value: 'anthropic', label: 'Anthropic' }, { value: 'openai', label: 'OpenAI' }];

/** Every resource owns cancellation and ignores responses from superseded requests. */
export function useResource<T>(path: string | null) {
  const [data, setData] = useState<T>();
  const [failure, setFailure] = useState<{ path: string; revision: number; message: string }>();
  const [revision, setRevision] = useState(0);
  const [settled, setSettled] = useState<{ path: string; revision: number }>();
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (!path) { setData(undefined); setLoadedPath(null); setSettled(undefined); loaded.current = null; return; }
    return startResource<T>(path, api<T>, {
      success: value => { setData(value); setLoadedPath(path); loaded.current = path; },
      failure: error => setFailure({ path, revision, message: (error instanceof Error ? error.message : 'Request failed') + (loaded.current === path ? ' Previously loaded data may be stale.' : '') }),
      complete: () => setSettled({ path, revision }),
    });
  }, [path, revision]);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const loading = !!path && (settled?.path !== path || settled?.revision !== revision);
  const error = failure?.path === path && failure.revision === revision ? failure.message : '';
  return { data: loadedPath === path ? data : undefined, error, loading, refresh };
}

export function useMutation() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const active = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function run<T>(path: string, method: string, body?: unknown): Promise<T | undefined> {
    if (active.current) return;
    active.current = true; setBusy(true); setError('');
    const send = () => api<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    try {
      return method === 'POST' && path.startsWith('/admin/api/managed-keys/')
        ? await whileIssuingKey(send) : await send();
    }
    catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : 'Change failed'); throw failure; }
    finally { active.current = false; if (mounted.current) setBusy(false); }
  }
  return { busy, error, run, clearError: () => setError('') };
}

export function Notice({ children, error = false }: { children?: ReactNode; error?: boolean }) {
  return children ? <div className={error ? 'cu-notice cu-error' : 'cu-notice'} role={error ? 'alert' : 'status'}>{children}</div> : null;
}
export function Loading() { return <div className="cu-loading" role="status" aria-live="polite">Loading…</div>; }
export function Heading({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return <div className="cu-heading"><div><h1>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{children}</div>;
}
export function Panel({ title, children }: { title: string; children: ReactNode }) { return <Box><BoxHeader><h2>{title}</h2></BoxHeader>{children}</Box>; }
export function Table({ headings, children, empty, label, paginate = true }: { headings: string[]; children: ReactNode; empty?: boolean; label?: string; paginate?: boolean }) {
  const rows = Children.toArray(children);
  const paging = usePagination(empty ? 0 : rows.length);
  const tableLabel = label || headings.filter(Boolean).join(', ');
  return <><p className="cu-table-hint" hidden={headings.length < 5}>Scroll horizontally to see all columns.</p><div className="cu-table-scroll" tabIndex={0} role="region" aria-label={tableLabel}><ResponsiveTable className={headings.length >= 5 ? 'cu-wide-table' : undefined}><thead><tr>{headings.map((heading, i) => <th key={i} scope="col">{heading || 'Actions'}</th>)}</tr></thead><tbody>{empty ? <tr><td colSpan={headings.length} className="cu-empty"><EmptyState>No matching records.</EmptyState></td></tr> : paginate ? rows.slice(paging.start, paging.end) : children}</tbody></ResponsiveTable></div>{paginate && <Pagination total={empty ? 0 : rows.length} paging={paging} label={tableLabel} />}</>;
}
/** Multi-choice dropdown: searchable checkbox list. An empty selection shows `emptyLabel`. */
export function MultiSelect({ label, values, onChange, items, emptyLabel = 'None selected', disabled = false }: { label: string; values: string[]; onChange: (values: string[]) => void; items: { value: string; label: string; note?: string }[]; emptyLabel?: string; disabled?: boolean }) {
  const id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [filter, setFilter] = useState('');
  useEffect(() => {
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close); return () => document.removeEventListener('pointerdown', close);
  }, []);
  const visible = items.filter(item => (item.label + ' ' + (item.note ?? '')).toLowerCase().includes(filter.toLowerCase()));
  const summary = values.length === 0 ? emptyLabel : values.length <= 2 ? values.join(', ') : values.length + ' selected';
  function toggle(value: string) { onChange(values.includes(value) ? values.filter(item => item !== value) : [...values, value]); }
  return <div className="cu-select-field"><span id={id + '-label'}>{label}</span><div className="cu-select" ref={root}
    onKeyDown={event => { if (event.key === 'Escape' && open) { event.preventDefault(); setOpen(false); trigger.current?.focus(); } }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button type="button" ref={trigger} disabled={disabled} aria-haspopup="true" aria-expanded={open} aria-controls={id} aria-labelledby={id + '-label ' + id + '-value'} onClick={() => setOpen(!open)}><span id={id + '-value'}>{summary}</span><span aria-hidden="true">⌄</span></button>
    {open && <div id={id} role="group" aria-labelledby={id + '-label'} className="cu-select-menu cu-multi-menu">
      <input type="search" autoFocus aria-label={'Search ' + label} placeholder="Search" value={filter} onChange={event => setFilter(event.target.value)} />
      <div className="cu-bar cu-multi-actions"><span className="cu-muted">{values.length} selected</span><button type="button" className="cu-link" disabled={!values.length} onClick={() => onChange([])}>Clear</button></div>
      {visible.length ? visible.map(item => <label key={item.value} className="cu-multi-option"><input type="checkbox" checked={values.includes(item.value)} onChange={() => toggle(item.value)} /><span>{item.label}{item.note && <span className="cu-muted"> · {item.note}</span>}</span></label>) : <p className="cu-muted">No matching models.</p>}
    </div>}
  </div></div>;
}

/** Custom select with keyboard, typeahead, focus restoration and click-away support. */
export function Select({ label, value, onChange, items, disabled = false }: { label: string; value: string; onChange: (value: string) => void; items: { value: string; label: string }[]; disabled?: boolean }) {
  const id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [focused, setFocused] = useState(0);
  const buffer = useRef({ value: '', at: 0 });
  const selected = Math.max(0, items.findIndex(item => item.value === value));
  const [place, setPlace] = useState<CSSProperties>();
  // The menu floats over the page, so opening it never resizes a row, card or table cell.
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const box = root.current?.getBoundingClientRect();
      if (!box) return;
      const width = Math.max(box.width, 160), below = innerHeight - box.bottom, up = below < 220 && box.top > below;
      setPlace({ position: 'fixed', right: 'auto', minWidth: width, left: Math.max(8, Math.min(box.left, innerWidth - width - 8)),
        maxHeight: Math.max(140, (up ? box.top : below) - 16), overflowY: 'auto',
        ...(up ? { top: 'auto', bottom: innerHeight - box.top + 4 } : { top: box.bottom + 4, bottom: 'auto' }) });
    };
    update();
    addEventListener('resize', update); addEventListener('scroll', update, true);
    return () => { removeEventListener('resize', update); removeEventListener('scroll', update, true); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>(`[data-option="${focused}"]`)?.focus({ preventScroll: true });
  }, [open, focused]);
  useEffect(() => {
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close); return () => document.removeEventListener('pointerdown', close);
  }, []);
  function choose(index: number) { if (!items[index]) return; onChange(items[index].value); setOpen(false); trigger.current?.focus(); }
  function key(event: KeyboardEvent) {
    if (disabled || !items.length) return;
    if (event.key === 'Tab') { setOpen(false); return; }
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); return; }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const current = open ? focused : selected;
      setFocused(event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))); setOpen(true);
    } else if (open && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); choose(focused); }
    else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey) {
      event.preventDefault(); const now = Date.now(); buffer.current = { value: (now - buffer.current.at < 600 ? buffer.current.value : '') + event.key.toLowerCase(), at: now };
      const match = items.findIndex(item => item.label.toLowerCase().startsWith(buffer.current.value)); if (match >= 0) { setFocused(match); setOpen(true); }
    }
  }
  return <div className="cu-select-field"><span id={id + '-label'}>{label}</span><div className="cu-select" ref={root} onKeyDown={key} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button type="button" ref={trigger} disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} aria-labelledby={id + '-label ' + id + '-value'} onClick={() => { setFocused(selected); setOpen(!open); }}><span id={id + '-value'}>{items[selected]?.label || 'Choose'}</span><span aria-hidden="true">⌄</span></button>
    {open && <div id={id} role="listbox" aria-labelledby={id + '-label'} className="cu-select-menu" style={place}>{items.map((item, index) => <button type="button" role="option" key={item.value} data-option={index} aria-selected={item.value === value} tabIndex={index === focused ? 0 : -1} onClick={() => choose(index)}>{item.label}</button>)}</div>}
  </div></div>;
}

export function Confirm({ title, description, onConfirm, onClose, busy }: { title: string; description: string; onConfirm: () => void; onClose: () => void; busy?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const node = dialog.current; node?.showModal(); return () => node?.close(); }, []);
  const id = useId();
  return <dialog className="cu-dialog" ref={dialog} aria-labelledby={id} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}><h2 id={id}>{title}</h2><p>{description}</p><div className="cu-bar"><button autoFocus onClick={onClose} disabled={busy}>Cancel</button><button className="cu-danger" disabled={busy} onClick={onConfirm}>{busy ? 'Saving…' : 'Confirm'}</button></div></dialog>;
}
