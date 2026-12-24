import { useEffect, useRef, useState, type ReactNode } from 'react';
import './tokens.css';
import './design.css';
export type Destination = readonly [string, string];
export function Tabs({
  label,
  items,
  current,
  locked = false,
}: {
  label: string;
  items: readonly Destination[];
  current: string;
  locked?: boolean;
}) {
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <nav className="tabs" ref={nav} aria-label={label}>
      {items.map(([id, name]) => (
        <a
          key={id}
          href={'#/' + id}
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) e.preventDefault();
          }}
          aria-current={current === id ? 'page' : undefined}
        >
          {name}
        </a>
      ))}
    </nav>
  );
}
function Jump({ items }: { items: readonly Destination[] }) {
  const [query, setQuery] = useState('');
  // TODO Stage 2: add member, key and request-ID results here.
  const results = items.filter(([, name]) => name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <form
      role="search"
      className="jump"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setQuery('');
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setQuery('');
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (results.length) {
          location.hash = '/' + results[0][0];
          setQuery('');
        }
      }}
    >
      <input
        type="search"
        aria-label="Jump to a page"
        placeholder="Jump to…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {query && (
        <div className="popup">
          {results.length ? (
            results.map(([id, name]) => (
              <a key={id} href={'#/' + id} onClick={() => setQuery('')}>
                {name}
              </a>
            ))
          ) : (
            <span role="status">No matching pages</span>
          )}
        </div>
      )}
    </form>
  );
}
export function Header({
  username,
  busy,
  logout,
  destinations,
  adminMember,
  children,
}: {
  username?: string;
  busy: boolean;
  logout: () => void;
  destinations?: readonly Destination[];
  adminMember?: boolean;
  children?: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function dismiss(e: PointerEvent) {
      if (menu.current && !menu.current.contains(e.target as Node)) menu.current.open = false;
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);
  const target = destinations ? 'admin-content' : 'main';
  return (
    <>
      <a
        className="skip"
        href={'#' + target}
        onClick={(e) => {
          e.preventDefault();
          document.getElementById(target)?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="hdr">
        <div className="hdr-top">
          <a className="logo" href={destinations ? '/manage' : adminMember ? '/?workspace=member' : '/'}>
            <i />
            control-usage
          </a>
          <span className="crumb">
            / <b>{destinations ? 'Admin' : 'Member portal'}</b>
          </span>
          {username && (
            <>
              {destinations && <Jump items={destinations} />}
              <details
                ref={menu}
                className="account"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.currentTarget.open = false;
                    e.currentTarget.querySelector('summary')?.focus();
                  }
                }}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
                }}
              >
                <summary aria-label={'Account @' + username}>{username.slice(0, 2).toUpperCase()}</summary>
                <div className="popup">
                  <strong>@{username}</strong>
                  {destinations && <a href="/?workspace=member#/overview">Member portal</a>}
                  {adminMember && <a href="/manage">Admin console</a>}
                  <button disabled={busy} onClick={logout}>
                    Sign out
                  </button>
                </div>
              </details>
            </>
          )}
        </div>
        {children}
      </header>
    </>
  );
}
