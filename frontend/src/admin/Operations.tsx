import { Figure } from '../shared/Figure';
import { useEffect } from 'react';
import { date, exact, Heading, Loading, Notice, Panel, Table, useResource } from './ui';
import { Meter } from './parts';
import './investigation.css';
import StreamProbe from './StreamProbe';
import {StatusLabel} from '../shared/design'
interface Check { id: string; label: string; state: 'ok' | 'failed' | 'unknown'; value: number | null; unit: string; consecutiveFailures: number; alerting: boolean }
interface Report { generatedAt: string | null; status: string; stale: boolean; checks: Check[] }
const explanations: Record<string, string> = {
  gateway: 'Checks the serving application locally. The intentionally stopped standby is excluded.',
  prometheus: 'Confirms metrics can be collected from a serving gateway.',
  worker_ready: 'Confirms the audit consumer is polling and its database is available.',
  worker_lag: 'Records waiting for projection. A sustained backlog above 1,024 needs attention.',
  wal_backup: 'Minutes since the latest database changes were copied to Google Drive and read back. Runs every two minutes; fails after 20 minutes or when the weekly restore test fails.',
  codex_logins: 'Hours until the first Codex login expires. Renewal starts at 48 hours, so under 24 means it has been failing.',
  offsite_archive: 'Hours since the nightly off-site archive of days older than 30 succeeded. Fails after 48 hours, or while any day is exported but not verified.',
  worker_backlog: 'Warns well before the gateway would refuse audit records (at 500,000 waiting, or two minutes without worker progress): the backlog has not drained below 1,024 in 15 minutes, or exceeds 50,000.',
  audit_guard: 'Confirms the gateway can admit audited requests within its safety limits.',
  upstream_auth: 'Observed 401/403 responses in the last ten minutes. No test inference is sent.',
  disk: 'Requires at least 10 GiB and 10% free on the workspace filesystem.',
  backup: 'Successful backup within 30 hours; a failed latest attempt needs attention.',
  backup_capacity: 'Warns before archive, database, store or restore-space budgets are exhausted.',
  restore: 'Successful isolated restore rehearsal within eight days; a failed latest attempt needs attention.',
  body_integrity: 'Request bodies stored as pieces must rebuild exactly; any mismatch or error in the last hour needs a look (the body stays inline).',
  growth_runway: 'Projected days until the database reaches the backup budget or the root disk drops below 10 GiB, from up to a week of hourly samples. Alerts under 14 days.',
  offsite_backup: 'Newest encrypted copy of a backup in Google Drive, read back and checked against its SHA-256, must be under 36 hours old; a failed upload or verification needs attention.',
};
export default function Operations({view}:{view:'health'|'backups'|'stream'}) {
 return <><Heading title={{health:'Health',backups:'Backups & recovery',stream:'Diagnostics'}[view]}/>
 {view==='health'?<Health/>:view==='stream'?<StreamProbe/>:<><Capacity/><Recovery/></>}
 </>
}
function Health() {
  const resource = useResource<Report>('/admin/operations');
  useEffect(() => { const interval = setInterval(resource.refresh, 60_000); return () => clearInterval(interval); }, [resource.refresh]);
  const data = resource.data;
  const stale = !!data && (data.stale || !data.generatedAt || Date.now() - Date.parse(data.generatedAt) > 180_000);
  const checks = data ? [...data.checks].sort((a, b) => Number(a.state === 'ok') - Number(b.state === 'ok')) : [];
  return <><div className="cu-bar cu-view-actions"><p className="cu-muted">Updates every minute{data?.generatedAt ? ' · Last collected ' + date(data.generatedAt) : ''}</p><button disabled={resource.loading} onClick={resource.refresh}>{resource.loading && data ? 'Loading…' : 'Refresh health'}</button></div><Notice error>{resource.error}</Notice>
    {!data && resource.loading ? <Loading /> : data && <>
      <Notice error={stale || data.status !== 'ok'}>{stale ? 'Monitoring report is missing or stale. Current health is unknown.' : data.status === 'ok' ? 'All monitored checks are healthy.' : data.status === 'alert' ? 'A sustained operational issue needs attention.' : 'One or more checks need attention; sustained checks will raise an alert.'}</Notice>
      <ul className="cu-checks">{checks.map(check => <li key={check.id} aria-label={check.label}><StatusLabel status={stale||check.state==='unknown'?'warn':check.state==='ok'?'good':check.alerting?'crit':'serious'}>{stale ? 'Stale' : check.state === 'ok' ? 'Healthy' : check.state === 'unknown' ? 'Unknown' : check.alerting ? 'Alert' : 'Needs attention'}</StatusLabel>
        <div><h2>{check.label}</h2><p className="cu-muted">{explanations[check.id]}</p>{check.consecutiveFailures > 0 && <p><Figure value={check.consecutiveFailures} /> consecutive unsuccessful {check.consecutiveFailures === 1 ? 'check' : 'checks'}</p>}</div>
        {check.unit && <strong>{check.value === null ? 'Unavailable' : ['worker_lag', 'worker_backlog', 'upstream_auth', 'body_integrity'].includes(check.id) ? <Figure value={check.value} /> : exact(check.value)} <small>{check.unit}</small></strong>}</li>)}</ul>
      <details className="cu-operation-scope"><summary>Monitoring scope and alerts</summary><p className="cu-muted">These checks run on the Coder workspace. They do not prove public tunnel reachability or upstream subscription compatibility. A host outage can also stop monitoring; an old report is shown as stale. Alerts appear here and in the host journal after three consecutive checks; they do not send email or messages.</p></details>
    </>}
  </>;
}
const size = (bytes: number) => bytes >= 1073741824 ? (bytes / 1073741824).toFixed(1) + ' GiB' : (bytes / 1048576).toFixed(1) + ' MiB';
function Capacity() {
  const capacity = useResource<{generatedAt:string|null;archiveObservedAt:string|null;status:string;stale:boolean;rows:{id:string;usedBytes:number;limitBytes:number;reserveBytes:number;remainingBytes:number;state:string}[]}>('/admin/backup-capacity');
  const data = capacity.data;
  const stale = !!data && (data.stale || !data.generatedAt || Date.now() - Date.parse(data.generatedAt) > 180_000);
  return <><div className="cu-bar cu-view-actions"><p className="cu-muted">Storage budgets for backup and restore.</p><button onClick={capacity.refresh} disabled={capacity.loading}>Refresh capacity</button></div><Notice error>{capacity.error}</Notice>{capacity.loading ? <Loading /> : data && <Panel title="Backup and restore capacity">
    <Notice error={stale || data.status !== 'ok'}>{stale ? 'Capacity observations unavailable or stale.' : data.status === 'ok' ? 'Current observations have budget headroom.' : 'Capacity needs attention before the next backup or restore.'}</Notice>
    <p className="cu-muted">Collected {date(data.generatedAt)} · Last archive observed {date(data.archiveObservedAt)}</p>
    <Table label="Backup capacity" paginate={false} headings={['Budget', 'Used', 'Observed or required', 'Ceiling or available', 'Archive reserve', 'Remaining', 'State']}>{data.rows.map(row => { const used = row.limitBytes ? 100 * row.usedBytes / row.limitBytes : 0; return <tr key={row.id}><td>{({archive:'Last archive',database:'Source database',store:'Backup store',backup_free:'Backup filesystem restore space',docker_free:'Docker filesystem restore space'} as Record<string,string>)[row.id] || row.id}</td><td><span className="cu-share"><Meter percent={used} tone={row.state === 'ok' ? 'good' : 'crit'} />{Math.round(used)}%</span></td><td>{size(row.usedBytes)}</td><td>{size(row.limitBytes)}</td><td>{size(row.reserveBytes)}</td><td>{size(row.remainingBytes)}</td><td>{row.state.replaceAll('_', ' ')}</td></tr>; })}</Table>
    <details><summary>How capacity is measured</summary><p className="cu-muted">Archive size is from the last completed backup, not a prediction of the next dump. Filesystem rows compare required restore reserve with available free space. Warnings use the configured policy threshold. Retention remains seven completed archives plus the protected verified copy.</p></details>
  </Panel>}</>;
}
function Recovery() {
  const recovery = useResource<{generatedAt:string|null;status:string;action:string;failedChecks:string[];stale:boolean}>('/admin/recovery');
  return <><div className="cu-bar cu-view-actions"><p className="cu-muted">Latest scheduled health review.</p><button onClick={recovery.refresh} disabled={recovery.loading}>Refresh report</button></div><Notice error>{recovery.error}</Notice>{recovery.loading ? <Loading /> : recovery.data && <Panel title="Hourly health review">
    <Notice error={recovery.data.stale}>{recovery.data.stale ? 'Hourly report unavailable or stale' : recovery.data.status.replaceAll('_', ' ')}</Notice><dl className="cu-coverage"><div><dt>Reviewed</dt><dd>{date(recovery.data.generatedAt)}</dd></div><div><dt>Action</dt><dd>{recovery.data.action.replaceAll('_', ' ')}</dd></div><div><dt>Failed checks</dt><dd>{recovery.data.failedChecks.length ? recovery.data.failedChecks.join(', ') : 'None reported'}</dd></div></dl>
    <details><summary>Automatic recovery scope</summary><p className="cu-muted">Automatic recovery is limited to reclaiming already-processed Kafka history when a verified capacity limit blocks auditing. Unfamiliar failures and unresolved audit writes require investigation. Code releases still use tested blue/green CD.</p></details>
  </Panel>}</>;
}
