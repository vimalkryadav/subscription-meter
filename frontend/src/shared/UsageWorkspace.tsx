import { ResponsiveTable } from '../shared/design';
import { Pagination, usePagination } from './Pagination';
import { lazy, Suspense, useEffect, useState } from 'react';
import { api } from './api';

const TimeLines = lazy(() => import('./charts/TimeLines').then(({ TimeLines }) => ({ default: TimeLines })));

type Tier = 'claude' | 'codex' | 'paid' | 'other';
interface Usage {
  tier: Tier;
  requests: number;
  tokens: number;
}
interface Entry {
  label: string;
  requests: number;
  tokens: number;
  you: boolean;
}
interface Overview {
  // TODO(stage 2): supply daily route and leaderboard counts alongside all-time totals.
  daily?: { time: number; claude: number; codex: number; paid: number }[];
  own: Usage[];
  leaderboard: Entry[];
}
const tiers = [
  { id: 'claude', name: 'Claude subscription', icon: '✳', note: 'Included subscription usage' },
  { id: 'codex', name: 'Codex subscription', icon: '◇', note: 'Included subscription usage' },
  { id: 'paid', name: 'Paid API fallback', icon: '↳', note: 'Metered OpenAI API usage' },
  { id: 'other', name: 'Other / unattributed', icon: '·', note: 'Not assigned to a routing tier' },
] as const;
const exact = new Intl.NumberFormat();
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
// Rounded for reading (1.2K, 3.7M); the exact figure stays available on hover.
const Figure = ({ value }: { value: number }) => (
  <span title={exact.format(value)}>{compact.format(value)}</span>
);

export default function UsageWorkspace({
  admin = false,
  view = 'usage',
}: {
  admin?: boolean;
  view?: 'usage' | 'leaderboard';
}) {
  const [revision, setRevision] = useState(0);
  const [metric, setMetric] = useState<'tokens' | 'requests'>('requests');
  const [result, setResult] = useState<{ revision: number; data?: Overview; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    api<Overview>(`${admin ? '/admin' : '/portal/api'}/usage-overview`, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ revision, data });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setResult({
            revision,
            error: error instanceof Error ? error.message : 'Usage is temporarily unavailable.',
          });
      });
    return () => controller.abort();
  }, [admin, revision]);
  const current = result?.revision === revision ? result : undefined;
  const data = current?.data;
  const total = data?.own.reduce((sum, row) => sum + row.requests, 0);
  const daily = data?.daily;
  const leaders = [...(data?.leaderboard ?? [])].sort((a, b) => b[metric] - a[metric]);
  const paging = usePagination(leaders.length);
  const leaderboard = view === 'leaderboard';
  return (
    <section className="ux-usage" aria-label={leaderboard ? 'Usage leaderboard' : 'Usage by route'}>
      <div className="ux-heading">
        <div>
          <span className="ux-kicker">{leaderboard ? 'Team activity' : 'Routing activity'}</span>
          <h2>{leaderboard ? 'Usage leaderboard' : admin ? 'Team usage by route' : 'Your usage by route'}</h2>
          <p>
            {leaderboard
              ? 'Activity totals by user. Usage is not a measure of productivity.'
              : 'See what ran on subscriptions and what reached the paid fallback.'}
          </p>
        </div>
        <div className="ux-filters">
          <button type="button" className="ux-refresh" onClick={() => setRevision((value) => value + 1)}>
            Refresh
          </button>
        </div>
      </div>
      {!current ? (
        <p className="ux-state" role="status">
          Loading activity…
        </p>
      ) : current.error ? (
        <p className="ux-state" role="alert">
          {current.error}
        </p>
      ) : (
        data &&
        (leaderboard ? (
          <>
            <div className="ux-filters ux-ranking">
              <div className="ux-segment" role="group" aria-label="Rank by">
                {(['requests', 'tokens'] as const).map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={metric === value}
                    onClick={() => {
                      setMetric(value);
                      paging.setPage(0);
                    }}
                  >
                    {value === 'requests' ? 'Requests' : 'Tokens'}
                  </button>
                ))}
              </div>
            </div>
            {leaders.length === 0 ? (
              <p className="ux-state">No leaderboard activity yet.</p>
            ) : (
              <div className="ux-table" tabIndex={0} role="region" aria-label="Leaderboard results">
                <ResponsiveTable>
                  <thead>
                    <tr>
                      <th scope="col">Rank</th>
                      <th scope="col">User</th>
                      <th scope="col" aria-sort={metric === 'requests' ? 'descending' : 'none'}>
                        Requests
                      </th>
                      <th scope="col" aria-sort={metric === 'tokens' ? 'descending' : 'none'}>
                        Observed tokens
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {leaders.slice(paging.start, paging.end).map((entry, offset) => (
                      <tr key={paging.start + offset} className={entry.you ? 'ux-you' : undefined}>
                        <td>
                          {paging.start + offset === 0 ||
                          entry[metric] !== leaders[paging.start + offset - 1][metric]
                            ? paging.start + offset + 1
                            : leaders.findIndex((other) => other[metric] === entry[metric]) + 1}
                        </td>
                        <th scope="row">
                          {entry.label}
                          {entry.you && ' (You)'}
                        </th>
                        <td>
                          <Figure value={entry.requests} />
                        </td>
                        <td>
                          <Figure value={entry.tokens} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </ResponsiveTable>
              </div>
            )}
            <Pagination total={leaders.length} paging={paging} label="Leaderboard" />
          </>
        ) : (
          <>
            <div className="ux-tiers">
              {tiers
                .filter(
                  (tier) =>
                    tier.id !== 'other' || data.own.some((row) => row.tier === 'other' && row.requests > 0),
                )
                .map((tier) => {
                  const usage = data.own.find((row) => row.tier === tier.id);
                  return (
                    <article
                      key={tier.id}
                      className="ux-tier"
                      style={
                        {
                          '--series': tier.id === 'other' ? 'var(--s-4)' : 'var(--s-' + tier.id + ')',
                        } as React.CSSProperties
                      }
                    >
                      <span className="ux-tier-icon" aria-hidden="true">
                        {tier.icon}
                      </span>
                      <h3>{tier.name}</h3>
                      <p>{tier.note}</p>
                      <dl>
                        <div>
                          <dt>Requests</dt>
                          <dd>
                            <Figure value={usage?.requests ?? 0} />
                          </dd>
                        </div>
                        <div>
                          <dt>Observed tokens</dt>
                          <dd>
                            <Figure value={usage?.tokens ?? 0} />
                          </dd>
                        </div>
                      </dl>
                    </article>
                  );
                })}
            </div>
            {!!total && (
              <div className="chart">
                <div className="legend" aria-label="Request share by route">
                  {tiers.map((tier) => {
                    const value = data.own.find((row) => row.tier === tier.id)?.requests;
                    return value ? (
                      <span key={tier.id}>
                        <i
                          style={{
                            background: tier.id === 'other' ? 'var(--s-4)' : 'var(--s-' + tier.id + ')',
                          }}
                        />
                        {tier.name} · {((100 * value) / total).toFixed(1)}%
                      </span>
                    ) : null;
                  })}
                </div>
              </div>
            )}
            {daily && daily.length > 1 && (
              <Suspense fallback={<p>Loading trend…</p>}>
                <section>
                  <h3>Requests per day by route</h3>
                  <TimeLines
                    aggregation="sum"
                    title="Requests per day by route"
                    from={daily[0].time}
                    to={daily.at(-1)!.time}
                    stepSeconds={86400}
                    series={(['claude', 'codex', 'paid'] as const).map((id) => ({
                      name: id[0].toUpperCase() + id.slice(1),
                      points: daily.map((row) => ({ time: row.time, value: row[id] })),
                    }))}
                  />
                </section>
              </Suspense>
            )}
          </>
        ))
      )}
      {data && (
        <p className="ux-footnote">
          All-time gateway activity. Observed tokens include cache activity and may be incomplete. These
          totals aren’t quota balances or charges.
        </p>
      )}
    </section>
  );
}
