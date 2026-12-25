import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';

/** The app's dropdown: a keyboard listbox as wide as its field, floating over the page. */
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
      const width = box.width, below = innerHeight - box.bottom, up = below < 220 && box.top > below;
      setPlace({ position: 'fixed', right: 'auto', width, left: Math.max(8, Math.min(box.left, innerWidth - width - 8)),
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
    <button type="button" ref={trigger} disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} aria-labelledby={id + '-label ' + id + '-value'} onClick={() => { setFocused(selected); setOpen(!open); }}><span id={id + '-value'} className="cu-clip" title={items[selected]?.label}>{items[selected]?.label || 'Choose'}</span><span aria-hidden="true">⌄</span></button>
    {open && <div id={id} role="listbox" aria-labelledby={id + '-label'} className="cu-select-menu" style={place}>{items.map((item, index) => <button type="button" role="option" key={item.value} data-option={index} aria-selected={item.value === value} tabIndex={index === focused ? 0 : -1} onClick={() => choose(index)} title={item.label}><span className="cu-clip">{item.label}</span></button>)}</div>}
  </div></div>;
}
