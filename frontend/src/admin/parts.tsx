import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/** Side panel beside the page. It takes focus on opening and gives it back on closing; it is not a modal dialog. */
export function Drawer({ label, title, actions, header, busy, onClose, children }: { label: string; title: string; actions?: ReactNode; header?: ReactNode; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null), [before] = useState(() => document.activeElement as HTMLElement | null);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    // A field with autoFocus inside the panel keeps the focus it already has.
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true });
    const key = (event: KeyboardEvent) => {
      // Dropdowns and dialogs handle their own Escape; in a field it must not discard typing.
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]') || (event.target as HTMLElement).matches?.('input:not([type=checkbox]), textarea')) return;
      close.current();
    };
    addEventListener('keydown', key);
    return () => { removeEventListener('keydown', key); if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, [before]);
  return <aside className="rq-drawer" ref={panel} tabIndex={-1} aria-busy={busy} aria-label={label}>
    <header><div className="cu-bar"><h2>{title}</h2>{actions}<button type="button" className="sm rq-close" onClick={onClose} aria-label="Close panel">✕</button></div>{header}</header>
    <div className="rq-body">{children}</div>
  </aside>;
}
export const usageTone = (percent: number | null) => percent === null ? 'none' : percent >= 90 ? 'crit' : percent >= 70 ? 'warn' : 'good';
export function Meter({ percent, tone = '', label }: { percent: number | null; tone?: string; label?: string }) {
  return <span className={'cu-meter ' + tone} {...(label ? { role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(percent ?? 0) } : { 'aria-hidden': true })}><i style={{ width: Math.max(0, Math.min(100, percent ?? 0)) + '%' }} /></span>;
}
/** Headline numbers in one line. */
export function Strip({ items }: { items: [string, ReactNode, ReactNode?][] }) {
  return <dl className="rq-stats">{items.map(([name, value, note]) => <div key={name}><dt>{name}</dt><dd>{value}</dd>{note && <dd className="cu-note">{note}</dd>}</div>)}</dl>;
}
export function Avatar({ name }: { name: string }) {
  let hue = 0;
  for (const letter of name) hue = (hue * 31 + letter.charCodeAt(0)) % 360;
  return <span className="cu-avatar" aria-hidden="true" style={{ background: `hsl(${hue} 45% 32%)` }}>{name.split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase()).join('')}</span>;
}
/** "3 h 12 min" between now and a time, in either direction. */
export function span(iso: string, now = Date.now()) {
  const minutes = Math.round(Math.abs(Date.parse(iso) - now) / 60000);
  if (minutes < 1) return 'moments';
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? hours + ' h' + (minutes % 60 ? ' ' + minutes % 60 + ' min' : '') : Math.floor(hours / 24) + ' days' + (hours % 24 ? ' ' + hours % 24 + ' h' : '');
}
export const ago = (iso: string | null) => !iso ? 'Not in 7 days' : Date.now() - Date.parse(iso) < 60000 ? 'Just now' : span(iso) + ' ago';
