import ConnectionSetup from '../shared/ConnectionSetup';
import { lazy, Suspense, useEffect, useState } from 'react';
import RouteErrorBoundary from '../shared/RouteErrorBoundary';
import { keepKeysMounted } from '../shared/keyNavigation';
import { ApiError, getSession } from '../shared/api';
import type { Session } from '../shared/api';
import { Heading, Loading, Notice, Panel, pretty, text, useMutation, useResource } from './ui';
import type { Row } from './ui';
import { Header, Tabs } from '../shared/design/Shell';
import { destinations, groups, link, resolveRoute, tabs, usage, type Page } from './navigation';
const Broker = lazy(() => import('./Broker'));
const VirtualKeyReviews = lazy(() => import('./VirtualKeyReviews'));
const UsageWorkspace = lazy(() => import('../shared/UsageWorkspace'));
const PlanAllowance = lazy(() => import('./QuotaUsage'));
const AccountSummary = lazy(() => import('./QuotaUsage').then((module) => ({ default: module.AccountSummary })));
const Metrics = lazy(() => import('./Metrics'));
const RequestExplorer = lazy(() => import('./RequestExplorer'));
const Accounting = lazy(() => import('./Accounting'));
const Operations = lazy(() => import('./Operations'));
const Connectors = lazy(() => import('./Connectors'));
const Profiles = lazy(() => import('./Profiles'));
const ProfileOverview = lazy(() => import('./MyKeys'));
const ManagedKeys = lazy(() => import('./MyKeys').then((module) => ({ default: module.ManagedKeys })));
const Members = lazy(() => import('./Management').then((module) => ({ default: module.Members })));
const MemberDirectory = lazy(() => import('./Management').then((module) => ({ default: module.MemberDirectory })));
const Approvals = lazy(() => import('./Management').then((module) => ({ default: module.Approvals })));
const Accounts = lazy(() => import('./Management').then((module) => ({ default: module.Accounts })));
const AuditLog = lazy(() => import('./Management').then((module) => ({ default: module.AuditLog })));
const AdminGuide = lazy(() => import('./AdminGuide'));
const Sessions = lazy(() => import('./Sessions').then((module) => ({ default: module.Sessions })));
const Routing = lazy(() => import('./Routing'));
/** Downloads the main tabs and charts while the browser is idle, so opening them needs only their data. */
function preloadTabs() {
  const load = () => void Promise.allSettled([import('../shared/UsageWorkspace'), import('../shared/charts/TimeLines'), import('./QuotaUsage'),
    import('./Accounting'), import('./Metrics'), import('./MyKeys'), import('./Management'), import('./RequestExplorer')]);
  if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 4000 }); else setTimeout(load, 1500);
}
const OpenAIApi = lazy(() => import('./Sessions').then((module) => ({ default: module.OpenAIApi })));

function Overview() {
  const [revision, setRevision] = useState(0);
  return (
    <>
      <UsageWorkspace admin />
      <div className="cu-bar">
        <button onClick={() => setRevision((value) => value + 1)}>Refresh account limits</button>
      </div>
      <AccountSummary revision={revision} />
    </>
  );
}
function SettingsNav({ page }: { page: Page }) {
  const [open, setOpen] = useState(false);
  const current = destinations.find(([id]) => id === page)?.[1];
  return (
    <aside className="side">
      <button
        className="section-toggle"
        aria-expanded={open}
        aria-controls="settings-nav"
        onClick={() => setOpen(!open)}
      >
        Settings section · {current} ▾
      </button>
      <nav id="settings-nav" aria-label="Settings sections" className={open ? 'open' : ''}>
        {groups.map(([name, links]) => (
          <div key={name}>
            <h4>{name}</h4>
            {links.map(([id, label]) => (
              <a
                key={id}
                href={'#/' + id}
                aria-current={id === page ? 'page' : undefined}
                onClick={() => setOpen(false)}
              >
                {label}
              </a>
            ))}
          </div>
        ))}
      </nav>
    </aside>
  );
}
function Content({ page, item }: { page: Page; item: string }) {
  switch (page) {
    case 'overview':
      return <Overview />;
    case 'requests':
      return <RequestExplorer />;
    case 'members':
      return <MemberDirectory />;
    case 'keys':
      return <ProfileOverview item={item} />;
    case 'usage/leaderboard':
      return <UsageWorkspace admin view="leaderboard" />;
    case 'usage/sessions':
      return <Sessions />;
    case 'usage/metrics':
      return <Metrics />;
    case 'usage/value':
      return <Accounting />;
    case 'usage/plan-allowance':
      return <PlanAllowance />;
    case 'settings/access-requests':
      return <Approvals />;
    case 'settings/accounts':
      return <Accounts />;
    case 'settings/audit-log':
      return <AuditLog />;
    case 'settings/profiles':
      return <Profiles item={item} />;
    case 'settings/members':
      return <Members item={item} />;
    case 'settings/managed-keys':
      return <ManagedKeys item={item} />;
    case 'settings/virtual-keys':
      return (
        <>
          <Heading title="Virtual keys" />
          <VirtualKeyReviews />
          <Broker view="keys" />
        </>
      );
    case 'settings/subscription-accounts':
      return <Routing view="accounts" item={item} />;
    case 'settings/routing-rules':
      return <Routing view="rules" />;
    case 'settings/model-mapping':
      return <Routing view="mapping" />;
    case 'settings/budget':
      return <Broker view="budget" />;
    case 'settings/model-prices':
      return <Broker view="prices" />;
    case 'settings/session-summaries':
      return <OpenAIApi />;
    case 'settings/connectors':
      return <Connectors />;
    case 'settings/claude-code':
      return <Connection setup />;
    case 'settings/health':
      return <Operations view="health" />;
    case 'settings/backups':
      return <Operations view="backups" />;
    case 'settings/diagnostics':
      return <Operations view="stream" />;
    case 'settings/gateway-status':
      return <Connection setup={false} />;
    case 'settings/guide':
      return <AdminGuide />;
  }
}
export default function AdminApp() {
  const [session, setSession] = useState<Session | null>(null),
    [authError, setAuthError] = useState(''),
    [retry, setRetry] = useState(0),
    [{ page, item }, setRoute] = useState(() => resolveRoute(location.hash));
  const section = page.split('/')[0];
  // Both navigation entries edit one routing revision. Keep the draft mounted between them.
  // Settings pages reopen for each linked item; Profiles just switches what it shows.
  const routeKey = page === 'settings/model-mapping' || page === 'settings/routing-rules' ? 'routing' : section === 'settings' ? page + '/' + item : page;
  const logout = useMutation();
  useEffect(() => {
    let current = true;
    const abort = new AbortController();
    setAuthError('');
    getSession(abort.signal)
      .then((value) => {
        if (!current) return;
        if (value.user.role !== 'admin') {
          location.replace('/');
          return;
        }
        setSession(value);
        preloadTabs();
      })
      .catch((failure) => {
        if (!current) return;
        if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403))
          location.replace('/');
        else setAuthError(failure instanceof Error ? failure.message : 'Could not check your session.');
      });
    return () => {
      current = false;
      abort.abort();
    };
  }, [retry]);
  useEffect(() => {
    const expired = () => {
      setSession(null);
      location.replace('/');
    };
    const navigate = () => {
      if (keepKeysMounted()) return;
      const route = resolveRoute(location.hash), next = route.page, hash = link(next, route.item);
      if (next !== 'usage/plan-allowance' && new URLSearchParams(location.search).has('account')) {
        const url = new URL(location.href);
        url.searchParams.delete('account');
        history.replaceState(history.state, '', url);
      }
      if (location.hash && location.hash !== hash) history.replaceState(history.state, '', hash);
      setRoute(route);
    };
    navigate();
    addEventListener('control-usage:session-expired', expired);
    addEventListener('hashchange', navigate);
    addEventListener('popstate', navigate);
    return () => {
      removeEventListener('control-usage:session-expired', expired);
      removeEventListener('hashchange', navigate);
      removeEventListener('popstate', navigate);
    };
  }, []);
  useEffect(() => {
    document.title = destinations.find(([id]) => id === page)?.[1] + ' · control-usage';
    document.getElementById('admin-content')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [page]);
  return (
    <div className="cu-admin">
      <Header
        username={session?.user.username}
        destinations={destinations}
        busy={logout.busy}
        logout={async () => {
          try {
            await logout.run('/portal/api/logout', 'POST', {});
            setSession(null);
            location.replace('/');
          } catch {
            /* shown below */
          }
        }}
      >
        {session && <Tabs label="Admin navigation" items={tabs} current={section} />}
      </Header>
      {!session ? (
        <main id="admin-content" className="cu-auth-state" tabIndex={-1}>
          <Notice error>{authError}</Notice>
          {authError ? (
            <div className="cu-bar">
              <button onClick={() => setRetry((value) => value + 1)}>Retry session check</button>
            </div>
          ) : (
            <Loading />
          )}
        </main>
      ) : (
        <>
          <main id="admin-content" className="page" tabIndex={-1}>
            <Notice error>{logout.error}</Notice>
            {section === 'usage' && <Tabs label="Usage views" items={usage} current={page} />}
            <div className={section === 'settings' ? 'with-side' : undefined}>
              {section === 'settings' && <SettingsNav key={page} page={page} />}
              <div>
                <RouteErrorBoundary key={routeKey}>
                  <Suspense fallback={<Loading />}>
                    <Content page={page} item={item} />
                  </Suspense>
                </RouteErrorBoundary>
              </div>
            </div>
          </main>
        </>
      )}
    </div>
  );
}

function Connection({ setup }: { setup: boolean }) {
  const status = useResource<Row>('/admin/status'),
    members = useResource<Row[]>('/admin/members');
  const base = location.origin + (location.protocol === 'https:' ? '/gateway' : '');
  const data = status.data;
  return (
    <>
      <Heading title={setup ? 'Claude Code setup' : 'Gateway status'}>
        <button disabled={status.loading} onClick={status.refresh}>
          Refresh status
        </button>
      </Heading>
      <Notice error>{status.error || members.error}</Notice>
      {members.data && !members.data.some((member) => member.active) && (
        <Notice>
          No active member keys. <a href="#/settings/members">Create a member key</a> to send requests through the gateway.
        </Notice>
      )}
      {setup ? (
        <Panel title="Claude Code settings">
          <ConnectionSetup gateway={base} />
          <details>
            <summary>Temporary setup · this terminal only</summary>
            <pre>
              {'export ANTHROPIC_BASE_URL="' +
                base +
                '"\nexport ANTHROPIC_AUTH_TOKEN="<your-member-key>"\nexport CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000\nunset ANTHROPIC_API_KEY\nclaude'}
            </pre>
            <p className="cu-muted">
              Use the member’s platform key. The upstream credential stays on the server. Captured inputs, outputs,
              and tool events are available to the administrator, subject to capture limits and retention.
            </p>
          </details>
        </Panel>
      ) : (
        <Panel title="Gateway status">
          {status.loading ? (
            <Loading />
          ) : data ? (
            <>
              <dl className="cu-coverage">
                <div>
                  <dt>Subscription compatibility</dt>
                  <dd>{text(data.subscriptionCompatibility)}</dd>
                </div>
                <div>
                  <dt>Upstream credential configured</dt>
                  <dd>{data.credentialConfigured ? 'Yes' : 'No'}</dd>
                </div>
                <div>
                  <dt>Audit readiness</dt>
                  <dd>{data.auditReady ? 'Ready' : 'Not ready'}</dd>
                </div>
                <div>
                  <dt>Capture policy</dt>
                  <dd>{text(data.capturePolicy)}</dd>
                </div>
                <div>
                  <dt>Detail retention</dt>
                  <dd>
                    {data.detailRetentionDays === 0
                      ? 'Kept indefinitely'
                      : `${text(data.detailRetentionDays)} days`}
                  </dd>
                </div>
                <div>
                  <dt>Runtime</dt>
                  <dd>
                    Java {text(data.runtime)} · {text(data.thread)} threads
                  </dd>
                </div>
              </dl>
              <details>
                <summary>All status metadata</summary>
                <pre>{pretty(data)}</pre>
              </details>
            </>
          ) : (
            <p className="cu-muted">Gateway status is unavailable. Refresh to try again.</p>
          )}
        </Panel>
      )}
    </>
  );
}
