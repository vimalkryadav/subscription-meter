import { useState, type ReactNode, type ComponentProps } from 'react';
import { Sparkline } from '../charts/Sparkline';
type Children = { children: ReactNode };
export function Box({ children }: { children: ReactNode }) {
  return <section className="cu-panel">{children}</section>;
}
export function BoxHeader({ children }: Children) {
  return <div className="box-header">{children}</div>;
}
export function Row({ children }: Children) {
  return <div className="row">{children}</div>;
}
export function Label({ children }: Children) {
  return <span className="pill">{children}</span>;
}
const icons = { good: '✓', warn: '⚠', serious: '!', crit: '✕' };
export function StatusLabel({ status, children }: Children & { status: keyof typeof icons }) {
  return (
    <span className={'pill ' + status}>
      <span aria-hidden="true">{icons[status]}</span>
      {children}
    </span>
  );
}
export function Button({
  variant = 'default',
  sm,
  className = '',
  ...props
}: ComponentProps<'button'> & { variant?: 'default' | 'primary' | 'danger'; sm?: boolean }) {
  return <button type="button" {...props} className={['cu-' + variant, sm ? 'sm' : '', className].join(' ')} />;
}
export function Stat({
  title,
  value,
  note,
  sparkline,
}: {
  title: string;
  value: ReactNode;
  note?: ReactNode;
  sparkline?: number[];
}) {
  return (
    <article className="cu-stat">
      <h2>{title}</h2>
      <strong>{value}</strong>
      {sparkline && <Sparkline title={title} values={sparkline} />}
      {note && <p>{note}</p>}
    </article>
  );
}
export function Field({ label, children }: Children & { label: string }) {
  return (
    <label>
      {label}
      {children}
    </label>
  );
}
export function Hint({ children }: Children) {
  return <p className="muted">{children}</p>;
}
export function DangerZone({ children }: Children) {
  return (
    <section className="danger-zone">
      <h3>Danger zone</h3>
      {children}
    </section>
  );
}
export function EmptyState({ children }: Children) {
  return (
    <div className="cu-empty" role="status">
      {children}
    </div>
  );
}
export function SecretReveal({ title, secret, onDone }: { title: string; secret: string; onDone: () => void }) {
  const [message, setMessage] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setMessage('Key copied.');
    } catch {
      setMessage('Select and copy the key manually.');
    }
  }
  return (
    <section className="cu-secret" aria-label={title}>
      <h3>{title}</h3>
      <p>Copy this key before closing this view. It won’t be shown again.</p>
      <pre tabIndex={0}>{secret}</pre>
      <Row>
        <Button variant="primary" autoFocus onClick={copy}>
          Copy key
        </Button>
        <Button onClick={onDone}>Done</Button>
        <span role="status">{message}</span>
      </Row>
    </section>
  );
}
// Read actual headers after commit, including rows rendered by child components and Markdown.
export function ResponsiveTable(props: ComponentProps<'table'>) {
  return (
    <table
      {...props}
      role="table"
      ref={(table) => {
        if (!table) return;
        // Mobile block layout can strip native table roles from the accessibility tree.
        const headers = table.tHead?.rows[0]?.cells;
        for (const group of [table.tHead, ...table.tBodies, table.tFoot]) {
          if (!group) continue;
          group.setAttribute('role', 'rowgroup');
          for (const row of group.rows) {
            row.setAttribute('role', 'row');
            for (const cell of row.cells) {
              if (cell.tagName === 'TH') {
                if (!cell.scope) cell.scope = group === table.tHead ? 'col' : 'row';
                cell.setAttribute('role', cell.scope.startsWith('row') ? 'rowheader' : 'columnheader');
              } else {
                cell.setAttribute('role', 'cell');
                if (headers && cell.colSpan === 1 && group.tagName === 'TBODY')
                  cell.dataset.label = headers[cell.cellIndex]?.textContent || 'Actions';
              }
            }
          }
        }
      }}
    />
  );
}
export function Segmented<T extends string | number>({
  label,
  values,
  value,
  onChange,
}: {
  label: string;
  values: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="cu-segments" role="group" aria-label={label}>
      {values.map((item) => (
        <button
          type="button"
          key={item.value}
          aria-pressed={value === item.value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
