import RouteErrorBoundary from '../shared/RouteErrorBoundary';
import { keepKeysMounted } from '../shared/keyNavigation';
import { ResponsiveTable } from '../shared/design';
import ConnectionSetup from '../shared/ConnectionSetup';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, getSession, setCsrf, type Session } from '../shared/api';
import { Header, Tabs } from '../shared/design/Shell';
import VirtualKeyRequest from './VirtualKeyRequest';
import Connectors from './Connectors';
import GatewayKeys from './GatewayKeys';
const UsageWorkspace = lazy(() => import('../shared/UsageWorkspace'));
const tabs = [
  ['overview', 'Overview'],
  ['keys', 'Keys'],
  ['setup', 'Setup'],
  ['connectors', 'Connectors'],
  ['leaderboard', 'Leaderboard'],
  ['developer-api', 'Developer API'],
] as const;
// The admin menu explicitly opens the member workspace. Ordinary admin sign-ins still go to /manage.
const memberWorkspace = new URLSearchParams(location.search).get('workspace') === 'member';
function currentView() {
  return tabs.find(([id]) => location.hash === '#/' + id)?.[0] ?? 'overview';
}

type AccessState = 'none' | 'pending' | 'approved' | 'active' | 'rejected' | 'revoked';
interface Usage {
  model: string;
  state: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}
interface Access {
  state: AccessState;
  token?: string;
  request?: { rpm: number; concurrency: number };
  member?: { rpm: number; concurrency: number };
  usage: Usage[];
}
const descriptions: Record<AccessState, string> = {
  none: 'Tell your administrator what you need access for. Once approved, you can create your personal token.',
  pending: 'Your administrator is reviewing your request. Refresh to check for an update.',
  approved: 'You’re approved. Create your personal token, then connect Claude Code.',
  active: 'Your gateway access is active.',
  rejected: 'Your administrator declined your request. You can update the reason and submit again.',
  revoked: 'Your access was revoked. Submit a new request if you need access again.',
};
const titles: Record<AccessState, string> = {
  none: 'Request access',
  pending: 'Awaiting approval',
  approved: 'Get your token',
  active: 'Your access',
  rejected: 'Request access again',
  revoked: 'Request access again',
};
export default function PortalApp() {
  const [session, setSession] = useState<Session | null>(null);
  const [access, setAccess] = useState<Access | null>(null);
  const [registering, setRegistering] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sessionFailed, setSessionFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [keysRevision, setKeysRevision] = useState(0);
  const [keysBusy, setKeysBusy] = useState(false);
  const [view, setView] = useState(currentView);
  useEffect(() => {
    const navigate = () => {
      if (!keepKeysMounted()) setView(currentView());
    };
    addEventListener('popstate', navigate);
    addEventListener('hashchange', navigate);
    return () => {
      removeEventListener('popstate', navigate);
      removeEventListener('hashchange', navigate);
    };
  }, []);
  useEffect(() => {
    document.title = tabs.find(([id]) => id === view)?.[1] + ' · Member portal';
    document.getElementById('main')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [view]);
  const busyRef = useRef(false);
  const generation = useRef(0);
  const gateway = location.origin + (location.protocol === 'https:' ? '/gateway' : '');
  const usage = access?.usage ?? [];
  const totals = usage.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      input: sum.input + row.input_tokens,
      output: sum.output + row.output_tokens,
    }),
    { requests: 0, input: 0, output: 0 },
  );
  function signedOut() {
    generation.current++;
    location.hash = '/overview';
    setView('overview');
    setCsrf('');
    setSessionFailed(false);
    setSession(null);
    setAccess(null);
    setToken('');
  }
  async function refresh(expected = generation.current) {
    const data = await api<{ access: Access }>('/portal/api/access');
    if (expected !== generation.current) return;
    const { token: original, ...access } = data.access;
    setAccess(access);
    setToken(access.state === 'active' ? (original ?? '') : '');
    setKeysRevision((revision) => revision + 1);
  }
  async function action(work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Request failed.');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  function applySession(value: Session) {
    generation.current++;
    setSessionFailed(false);
    setToken('');
    setAccess(null);
    setCsrf(value.csrfToken);
    setSession(value);
    if (value.user.role === 'admin' && !memberWorkspace) {
      location.replace('/manage');
      return false;
    }
    return true;
  }
  useEffect(() => {
    let alive = true;
    const abort = new AbortController();
    const expired = () => {
      signedOut();
      setError('Please sign in again to continue.');
    };
    window.addEventListener('control-usage:session-expired', expired);
    getSession(abort.signal)
      .then(async (value) => {
        if (alive && applySession(value)) await refresh();
      })
      .catch((cause) => {
        if (alive && !(cause instanceof ApiError && cause.status === 401)) {
          setError(cause.message);
          setSessionFailed(true);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      abort.abort();
      window.removeEventListener('control-usage:session-expired', expired);
    };
  }, []);
  async function retrySession() {
    await action(async () => {
      setLoading(true);
      try {
        const value = await getSession();
        if (applySession(value)) await refresh();
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) signedOut();
        else throw cause;
      } finally {
        setLoading(false);
      }
    });
  }
  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    await action(async () => {
      const body = {
        username: data.get('username'),
        password: data.get('password'),
        ...(registering ? { displayName: data.get('displayName') } : {}),
      };
      const value = await api<Session>(`/portal/api/${registering ? 'register' : 'login'}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      form.reset();
      if (applySession(value)) await refresh();
    });
  }
  async function issue() {
    await action(async () => {
      const issued = await api<{ key: string }>('/portal/api/token', { method: 'POST', body: '{}' });
      setToken(issued.key);
      setAccess((current) => (current ? { ...current, state: 'active' } : current));
      location.hash = '/keys';
      await refresh();
    });
  }
  const redirect = session?.user.role === 'admin' && !memberWorkspace;
  const waiting = loading || redirect || Boolean(session && !access && busy);
  return (
    <>
      <Header
        adminMember={session?.user.role === 'admin'}
        username={redirect ? undefined : session?.user.username}
        busy={busy || keysBusy}
        logout={() =>
          action(async () => {
            await api('/portal/api/logout', { method: 'POST', body: '{}' });
            signedOut();
          })
        }
      >
        {session && !redirect && <Tabs label="Workspace sections" items={tabs} current={view} locked={keysBusy} />}
      </Header>
      <main id="main" className="page" tabIndex={-1}>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {waiting ? (
          <div className="portal-loading" role="status">
            Loading…
          </div>
        ) : sessionFailed && !session ? (
          <section className="card account-retry">
            <h1>Couldn’t load your account</h1>
            <p>Check your connection and try again.</p>
            <button disabled={busy} onClick={retrySession}>
              Try again
            </button>
          </section>
        ) : !session ? (
          <section className="welcome">
            <div className="intro">
              <div className="eyebrow">Claude Code for your team</div>
              <h1>
                One workspace.
                <br />
                Three routes.
              </h1>
              <p>Connect your terminal with a personal token and see your usage in one place.</p>
              <p className="muted">
                New here? Create an account, request access, and connect after your administrator approves it.
              </p>
            </div>
            <section className="card auth-card" aria-labelledby="auth-title">
              <div className="tabs" role="group" aria-label="Account access">
                {[false, true].map((create) => (
                  <button
                    type="button"
                    key={String(create)}
                    disabled={busy}
                    aria-pressed={create === registering}
                    onClick={() => {
                      setRegistering(create);
                      setError('');
                    }}
                  >
                    {create ? 'Create account' : 'Sign in'}
                  </button>
                ))}
              </div>
              <h2 id="auth-title">{registering ? 'Create your account' : 'Welcome back'}</h2>
              <p className="muted">
                {registering
                  ? 'Gateway access is approved separately.'
                  : 'Sign in to manage your token and usage.'}
              </p>
              <form key={String(registering)} onSubmit={submitAuth} aria-busy={busy}>
                <fieldset disabled={busy}>
                  {registering && (
                    <>
                      <label htmlFor="displayName">Your name</label>
                      <input id="displayName" name="displayName" maxLength={55} autoComplete="name" required />
                    </>
                  )}
                  <label htmlFor="username">Username</label>
                  <input
                    id="username"
                    name="username"
                    minLength={3}
                    maxLength={40}
                    pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{2,39}"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                  />
                  <label htmlFor="password">Password</label>
                  <input
                    id="password"
                    name="password"
                    type="password"
                    minLength={registering ? 12 : 1}
                    maxLength={128}
                    autoComplete={registering ? 'new-password' : 'current-password'}
                    aria-describedby={registering ? 'password-help' : undefined}
                    required
                  />
                  {registering && (
                    <p id="password-help" className="muted">
                      At least 12 characters. Use a password for this platform.
                    </p>
                  )}
                  <button className="wide">
                    {busy ? 'Loading…' : registering ? 'Create account' : 'Sign in'}
                  </button>
                </fieldset>
              </form>
            </section>
          </section>
        ) : (
          <section id="portal">
            <div className="page-heading">
              <div>
                <div className="eyebrow">Member workspace</div>
                <h1>{session.user.displayName}</h1>
                <p className="muted">@{session.user.username}</p>
              </div>
              <button disabled={busy || keysBusy} className="secondary" onClick={() => action(() => refresh())}>
                {busy ? 'Loading…' : 'Refresh'}
              </button>
            </div>

            {access?.state === 'active' && (view === 'overview' || view === 'leaderboard') && (
              <div className="member-overview">
                <RouteErrorBoundary key={view}>
                  <Suspense fallback={<p role="status">Loading activity…</p>}>
                    <UsageWorkspace view={view === 'leaderboard' ? 'leaderboard' : 'usage'} />
                  </Suspense>
                </RouteErrorBoundary>
              </div>
            )}
            {access?.state !== 'active' && ['keys', 'setup', 'leaderboard'].includes(view) && (
              <section className="card member-overview">
                <h2>Activate your workspace access</h2>
                <a href="#/overview">Go to access</a>
              </section>
            )}
            {view === 'connectors' && <Connectors revision={keysRevision} />}
            {view === 'developer-api' && (
              <div className="member-overview">
                <VirtualKeyRequest />
              </div>
            )}
            {((view === 'keys' && access?.state === 'active') ||
              (view === 'overview' && access?.state !== 'active')) &&
              (!access ? (
                <section className="card">
                  <h2>Unable to load your access</h2>
                  <p>Use Refresh to try again.</p>
                </section>
              ) : (
                <>
                  <section className="card access-card" aria-labelledby="access-title">
                    <div className="row">
                      <h2 id="access-title">{titles[access.state]}</h2>
                      <span className="pill">
                        <span aria-hidden="true">
                          {access.state === 'active' || access.state === 'approved'
                            ? '✓'
                            : access.state === 'revoked' || access.state === 'rejected'
                              ? '✕'
                              : '○'}
                        </span>
                        {access.state === 'none' ? 'Not requested' : access.state}
                      </span>
                    </div>
                    <p>{descriptions[access.state]}</p>
                    {access.state === 'approved' && access.request && (
                      <p>
                        Approved member defaults · {access.request.rpm} requests/minute ·{' '}
                        {access.request.concurrency} concurrent requests
                      </p>
                    )}
                    <p className="muted">
                      New keys start on the Default profile. The assigned profile sets each key’s limits.
                    </p>
                    {['none', 'rejected', 'revoked'].includes(access.state) && (
                      <form
                        className="access-request"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const form = event.currentTarget;
                          const reason = new FormData(form).get('reason');
                          void action(async () => {
                            await api('/portal/api/key-requests', {
                              method: 'POST',
                              body: JSON.stringify({ reason }),
                            });
                            form.reset();
                            await refresh();
                          });
                        }}
                      >
                        <label htmlFor="reason">What will you use this access for?</label>
                        <textarea
                          id="reason"
                          name="reason"
                          maxLength={500}
                          required
                          disabled={busy}
                          placeholder="Describe your project or team."
                        />
                        <button disabled={busy}>{busy ? 'Loading…' : 'Request access'}</button>
                      </form>
                    )}
                    {access.state === 'approved' && (
                      <>
                        <button disabled={busy} onClick={issue}>
                          {busy ? 'Loading…' : 'Create my token'}
                        </button>
                        <p className="muted">You can view your token here at any time. Keep it private.</p>
                      </>
                    )}
                    <details className="capture-details">
                      <summary>Requests and responses are recorded and sessions are summarized</summary>
                      <p>
                        Forwarded requests, responses, and tool events are recorded for administrator review,
                        subject to capture limits and retention. Recognized credentials are redacted; project code
                        and other content may be retained.
                      </p>
                      <p>
                        After a Claude Code session goes idle, your prompts and the names of tools and files used
                        are sent to OpenAI’s API to produce a short summary and category for your administrator.
                        Tool outputs and file contents are not included.
                      </p>
                    </details>
                  </section>
                  {access.state === 'active' && (
                    <GatewayKeys
                      legacyToken={token}
                      revision={keysRevision}
                      onLegacyTokenChange={setToken}
                      onBusyChange={setKeysBusy}
                    />
                  )}
                </>
              ))}
            {view === 'setup' && access?.state === 'active' && (
              <section className="card setup-card">
                <h2>Connect Claude Code</h2>
                <ConnectionSetup gateway={gateway} />
              </section>
            )}
            {view === 'overview' && access && (access.state === 'active' || usage.length > 0) && (
              <section className="card usage-card" aria-labelledby="usage-title">
                <div className="row">
                  <h2 id="usage-title">Your usage</h2>
                  <span className="muted">Last 30 days</span>
                </div>
                {usage.length > 0 ? (
                  <>
                    <dl className="usage-summary">
                      <div>
                        <dt>Requests</dt>
                        <dd>{totals.requests.toLocaleString()}</dd>
                      </div>
                      <div>
                        <dt>Input tokens</dt>
                        <dd>{totals.input.toLocaleString()}</dd>
                      </div>
                      <div>
                        <dt>Output tokens</dt>
                        <dd>{totals.output.toLocaleString()}</dd>
                      </div>
                    </dl>
                    <details>
                      <summary>Usage by model and result</summary>
                      <div className="scroll" tabIndex={0} role="region" aria-label="Usage by model">
                        <ResponsiveTable>
                          <thead>
                            <tr>
                              {['Model', 'Result', 'Requests', 'Input', 'Output', 'Cache write', 'Cache read'].map(
                                (label) => (
                                  <th scope="col" key={label}>
                                    {label}
                                  </th>
                                ),
                              )}
                            </tr>
                          </thead>
                          <tbody>
                            {usage.map((row, index) => (
                              <tr key={`${row.model}-${row.state}-${index}`}>
                                {[
                                  row.model,
                                  row.state,
                                  row.requests,
                                  row.input_tokens,
                                  row.output_tokens,
                                  row.cache_creation_input_tokens,
                                  row.cache_read_input_tokens,
                                ].map((value, i) => (
                                  <td key={i}>{typeof value === 'number' ? value.toLocaleString() : value}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </ResponsiveTable>
                      </div>
                    </details>
                    <p className="muted">
                      Observed tokens, not your remaining subscription allowance or a bill. Cache tokens are listed
                      in the breakdown.
                    </p>
                  </>
                ) : (
                  <p>Your usage will appear after your first gateway request.</p>
                )}
              </section>
            )}
          </section>
        )}
      </main>
      <footer>control-usage · Team access to Claude Code</footer>
    </>
  );
}
