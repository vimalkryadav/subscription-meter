#!/usr/bin/env python3
"""Bounded local-only operational snapshot. Logs fixed check IDs, never dependency bodies."""
import base64
import datetime as dt
import fcntl
import json
import math
import os
from pathlib import Path
import shutil
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / 'deploy/operations'
CHECKS = ('gateway', 'prometheus', 'worker_ready', 'worker_lag', 'worker_backlog', 'audit_guard', 'upstream_auth', 'disk', 'backup', 'restore', 'backup_capacity',
          'body_integrity', 'growth_runway',
          'offsite_backup', 'offsite_archive', 'wal_backup', 'codex_logins')
# Alert when either budget is projected to run out within this many days.
RUNWAY_ALERT_DAYS = 14
RUNWAY_MIN_HISTORY_HOURS = 24
RUNWAY_KEEP_HOURS = 8 * 24
ROOT_DISK_FLOOR = 10 * 1024**3
# The gateway refuses new audit records at 500,000 waiting (or when the worker stops committing for two minutes).
# Warn long before: a backlog that has not drained below 1,024 in 15 minutes means the worker is not keeping up,
# and 50,000 waiting is a tenth of the admission limit.
BACKLOG_WINDOW = '15m'
BACKLOG_DRAINED = 1024
BACKLOG_HIGH = 50_000
WORKER_UP = ' and on(instance,job) (up{job="control-usage-audit-worker"} == 1))'
# The nightly off-site archive (scripts/archive_old_days.py) must succeed at least every 48 hours, and no day may
# stay exported without a verified copy (a failed verification leaves it so until a later export verifies).
ARCHIVE_MAX_HOURS = 48

def read_json(path):
    with path.open('rb') as stream:
        body = stream.read(32769)
    if len(body) > 32768: raise ValueError('oversize')
    value = json.loads(body)
    if not isinstance(value, dict): raise ValueError('object required')
    return value

def query(expression, now):
    url = 'http://127.0.0.1:9190/api/v1/query?' + urllib.parse.urlencode({'query': expression, 'time': now, 'timeout': '2s'})
    with urllib.request.urlopen(url, timeout=3) as response: body = response.read(32769)
    if len(body) > 32768: raise ValueError('oversize')
    data = json.loads(body)
    if data.get('status') != 'success' or data['data']['resultType'] != 'vector': raise ValueError('query failed')
    rows = data['data']['result']
    if len(rows) != 1: raise ValueError('missing or ambiguous metric')
    value = float(rows[0]['value'][1])
    if not math.isfinite(value): raise ValueError('non-finite metric')
    return value

def age_hours(value, now):
    age = (now - dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()) / 3600
    if age < -0.02: raise ValueError('future timestamp')
    return max(0, age)

def backup_check(data, restore, now):
    age = age_hours(data.get('lastRestoreAt' if restore else 'lastSuccessAt', ''), now)
    latest = data.get('lastRestoreState' if restore else 'lastAttemptState')
    fresh = age <= (192 if restore else 30)
    healthy = latest == 'ok' and fresh
    if latest == 'running' and fresh:
        try:
            attempt_age = age_hours(data.get('lastRestoreAttemptAt' if restore else 'lastAttemptAt', ''), now)
            healthy = attempt_age <= 20 / 60
        except (ValueError, TypeError, AttributeError):
            healthy = False
    return ('ok' if healthy else 'failed', round(age, 2), 'hours')

def capacity_check(data, now):
    age = age_hours(data.get('generatedAt', ''), now)
    if age > 3/60 or data.get('status') not in ('ok', 'warning', 'failed'):
        return ('unknown', None, '')
    return ('ok' if data['status'] == 'ok' else 'failed', None, '')

def runway_samples(capacity, now, history_path):
    """Hourly (time, database bytes, Docker filesystem free bytes) samples, at most eight days."""
    rows = {r.get('id'): r for r in capacity.get('rows', []) if isinstance(r, dict)}
    database, docker = rows.get('database'), rows.get('docker_free')
    if not database or not docker: raise ValueError('capacity rows missing')
    sample = [now, int(database['usedBytes']), int(database['limitBytes']), int(docker['limitBytes'])]
    try: history = read_json(history_path).get('samples', [])
    except Exception: history = []
    history = [h for h in history if isinstance(h, list) and len(h) == 4 and now - RUNWAY_KEEP_HOURS * 3600 <= h[0] <= now]
    if not history or now - history[-1][0] >= 3600: history.append(sample)
    temporary = history_path.with_suffix('.tmp')
    with temporary.open('w') as stream: json.dump({'samples': history}, stream)
    os.replace(temporary, history_path)
    return history, sample

def runway_days(history, sample):
    """Days until the database reaches the backup budget or the Docker filesystem drops below its floor."""
    first = history[0]
    hours = (sample[0] - first[0]) / 3600
    if hours < RUNWAY_MIN_HISTORY_HOURS: return None
    days = hours / 24
    growth = (sample[1] - first[1]) / days
    shrink = (first[3] - sample[3]) / days
    limits = []
    if growth > 0: limits.append((sample[2] - sample[1]) / growth)
    if shrink > 0: limits.append((sample[3] - ROOT_DISK_FLOOR) / shrink)
    return max(0.0, min(limits)) if limits else float('inf')

def runway_check(capacity, now, history_path):
    if age_hours(capacity.get('generatedAt', ''), now) > 3/60: return ('unknown', None, 'days')
    history, sample = runway_samples(capacity, now, history_path)
    days = runway_days(history, sample)
    if days is None: return ('ok', None, 'days')
    if days == float('inf'): return ('ok', 999.0, 'days')
    return ('ok' if days >= RUNWAY_ALERT_DAYS else 'failed', round(min(days, 999.0), 1), 'days')

# Off-site backup copies (scripts/offsite_backup.py): the newest verified copy must be under 36 hours old.
OFFSITE_MAX_HOURS = 36

def offsite_check(data, now):
    """Failed when the newest verified off-site copy is too old, or the latest run failed verification or upload."""
    age = age_hours(data.get('newestCopyCreatedAt') or '', now)
    healthy = data.get('lastAttemptState') in ('ok', 'running') and age <= OFFSITE_MAX_HOURS
    return ('ok' if healthy else 'failed', round(age, 2), 'hours')

def archive_check(data, now):
    age = age_hours(data.get('lastSuccessAt', ''), now)
    healthy = age <= ARCHIVE_MAX_HOURS and data.get('stuckExported') == 0
    return ('ok' if healthy else 'failed', round(age, 2), 'hours')

# Continuous backup (scripts/continuous_backup.py) ships every two minutes, and a restore from it is rehearsed weekly.
WAL_MAX_MINUTES = 20

def wal_check(data, now):
    minutes = age_hours(data.get('lastSuccessAt') or '', now) * 60
    healthy = minutes <= WAL_MAX_MINUTES and data.get('waiting', 0) == 0 and data.get('lastRestoreState') != 'failed'
    return ('ok' if healthy else 'failed', round(minutes, 1), 'minutes')

# Renewal starts 48 hours before expiry, so less than 24 left means it has been failing for a day.
LOGIN_MIN_HOURS = 24

def logins_check(now, folders=None):
    """Hours until the first published Codex access token expires. Reads only the expiry claim."""
    if folders is None:
        runtime = Path(os.environ.get('CONTROL_USAGE_RUNTIME_ROOT', ROOT))
        folders = [ROOT.parent/'control-usage-openai/gateway-token', *sorted((runtime/'secrets/extra-credentials').glob('codex-*'))]
    hours = []
    for folder in folders:
        payload = (folder/'access-token').read_text().split('.')[1]
        hours.append((json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))['exp'] - now) / 3600)
    return ('ok' if min(hours) >= LOGIN_MIN_HOURS else 'failed', round(max(0, min(hours)), 1), 'hours left')

def backlog_check(now):
    """Failed when the worker is falling behind: its backlog never drained in the window, or it is already high."""
    lowest = query('max(min_over_time(control_usage_audit_worker_records_lag[' + BACKLOG_WINDOW + '])' + WORKER_UP, now)
    current = query('max(control_usage_audit_worker_records_lag' + WORKER_UP, now)
    healthy = 0 <= lowest <= BACKLOG_DRAINED and 0 <= current <= BACKLOG_HIGH
    return ('ok' if healthy else 'failed', round(max(lowest, current)), 'records')

def collect(now):
    result = {}
    def check(key, operation):
        try: result[key] = operation()
        except Exception: result[key] = ('unknown', None, '')
    def metric(key, expression, healthy, unit=''):
        def get():
            value = query(expression, now)
            return ('ok' if healthy(value) else 'failed', round(value, 3), unit)
        check(key, get)
    manifest = None
    try: manifest = read_json(ROOT/'deploy/state/release.json')
    except Exception: pass
    active = manifest.get('active') if manifest else None
    if active not in ('blue', 'green'): active = None
    # Inspect the actual serving slot; intentionally stopped standby is not an outage.
    def gateway():
        import blue_green
        if not active: raise ValueError('unknown active slot')
        colors = [active]
        if manifest.get('phase') in ('preparing', 'switching', 'draining'): colors = ['blue', 'green']
        healthy = False
        for color in colors:
            try:
                state = blue_green.api(color, timeout=2)
                healthy = healthy or (state.get('ready') is True and state.get('unsettled') == 0)
            except Exception: pass
        return ('ok' if healthy else 'failed', int(healthy), '')
    check('gateway', gateway)
    selector = '{job="subscription-meter",instance="app-' + active + ':8180"}' if active else '{job="subscription-meter"}'
    if manifest and manifest.get('phase') in ('preparing', 'switching', 'draining'): selector = '{job="subscription-meter"}'
    metric('prometheus', 'max(up' + selector + ')', lambda v: v == 1)
    metric('worker_ready', 'min(control_usage_audit_worker_ready and on(instance,job) (up{job="control-usage-audit-worker"} == 1))', lambda v: v == 1)
    metric('worker_lag', 'max(control_usage_audit_worker_records_lag and on(instance,job) (up{job="control-usage-audit-worker"} == 1))', lambda v: 0 <= v <= 1024, 'records')
    check('worker_backlog', lambda: backlog_check(now))
    metric('audit_guard', 'max(meter_audit_guard_ready' + selector + ' and on(instance,job) (up' + selector + ' == 1))', lambda v: v == 1)
    if result.get('prometheus', ('unknown',))[0] == 'ok':
        metric('upstream_auth', 'sum(increase(meter_requests_total{status=~"401|403"}[10m])) or vector(0)', lambda v: v == 0, 'responses / 10 min')
    else:
        result['upstream_auth'] = ('unknown', None, 'responses / 10 min')
    def disk():
        usage = shutil.disk_usage(ROOT)
        free_gib = usage.free / 1024**3
        return ('ok' if free_gib >= 10 and usage.free / usage.total >= .10 else 'failed', round(free_gib, 2), 'GiB free')
    check('disk', disk)
    for restore, key in ((False, 'backup'), (True, 'restore')):
        check(key, lambda restore=restore: backup_check(read_json(REPORT_DIR/'backup-status.json'), restore, now))
    check('backup_capacity', lambda: capacity_check(read_json(REPORT_DIR/'backup-capacity.json'), now))
    check('offsite_archive', lambda: archive_check(read_json(REPORT_DIR/'archive-status.json'), now))
    check('growth_runway', lambda: runway_check(read_json(REPORT_DIR/'backup-capacity.json'), now, REPORT_DIR/'runway-history.json'))
    if result.get('prometheus', ('unknown',))[0] == 'ok':
        # Any body that did not rebuild exactly stays inline, but needs a look.
        metric('body_integrity', 'sum(increase(meter_capture_compactor_rows_total{result=~"mismatch|error"}[1h])) or vector(0)', lambda v: v == 0, 'rows / hour')
    else:
        result['body_integrity'] = ('unknown', None, 'rows / hour')
    check('wal_backup', lambda: wal_check(read_json(REPORT_DIR/'wal-backup.json'), now))
    check('codex_logins', lambda: logins_check(now))
    check('offsite_backup', lambda: offsite_check(read_json(REPORT_DIR/'offsite-backup.json'), now))
    return result

def report(checks, previous, now):
    prior_rows = previous.get('checks', [])
    old = {c.get('id'): c for c in prior_rows if isinstance(c, dict) and c.get('id') in CHECKS} if isinstance(prior_rows, list) else {}
    previous_fresh = False
    try: previous_fresh = 0 <= now - dt.datetime.fromisoformat(previous['generatedAt']).timestamp() <= 180
    except Exception: pass
    rows = []
    transitions = []
    for key in CHECKS:
        state, value, unit = checks.get(key, ('unknown', None, ''))
        prior = old.get(key, {})
        prior_count = prior.get('consecutiveFailures', 0)
        if type(prior_count) is not int or not 0 <= prior_count <= 999: prior_count = 0
        failures = min(999, prior_count + 1) if state != 'ok' and previous_fresh else int(state != 'ok')
        alerting = failures >= 3
        if alerting and not prior.get('alerting'): transitions.append('ALERT ' + key)
        if state == 'ok' and prior.get('alerting'): transitions.append('RECOVERED ' + key)
        rows.append({'id': key, 'state': state, 'value': value, 'unit': unit, 'consecutiveFailures': failures, 'alerting': alerting})
    status = 'ok' if all(c['state'] == 'ok' for c in rows) else ('alert' if any(c['alerting'] for c in rows) else 'degraded')
    return {'schemaVersion': 1, 'generatedAt': dt.datetime.fromtimestamp(now, dt.timezone.utc).isoformat(), 'status': status, 'checks': rows}, transitions

LABELS = {'gateway': 'The gateway is not ready', 'prometheus': 'Metrics collection stopped', 'worker_ready': 'The audit worker is not ready',
          'worker_lag': 'Audit records are piling up', 'worker_backlog': 'The audit worker is falling behind',
          'audit_guard': 'The gateway may refuse requests: audit storage is not ready', 'upstream_auth': 'A provider is rejecting our login',
          'disk': 'The disk is nearly full', 'backup': 'The daily database backup failed or is late', 'restore': 'The weekly restore test failed or is late',
          'backup_capacity': 'Backup space is running low', 'body_integrity': 'A stored request body failed its check',
          'growth_runway': 'Storage will run out within two weeks', 'offsite_backup': 'The Google Drive backup copy failed or is late',
          'offsite_archive': 'The nightly Google Drive archive failed or is late',
          'wal_backup': 'Continuous backup stopped, or its restore test failed', 'codex_logins': 'A Codex login is about to expire'}

def notify(transitions, path=None):
    """Post alerts to the operator's chat webhook, when one is configured. Fixed wording only."""
    path = path or Path(os.environ.get('CONTROL_USAGE_ALERT_WEBHOOK_FILE', '/home/coder/recovery/alert-webhook'))
    if not transitions or not path.is_file(): return False
    url = path.read_text().strip()
    if not url.startswith('https://'): raise ValueError('webhook must use https')
    lines = [('\u26a0\ufe0f ' if kind == 'ALERT' else '\u2705 Fixed: ') + LABELS[key] for kind, key in (t.split(' ', 1) for t in transitions)]
    text = 'vimal-code\n' + '\n'.join(lines)
    body = json.dumps({'content' if 'discord.com/' in url else 'text': text}).encode()
    request = urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json', 'User-Agent': 'operations-monitor'})
    with urllib.request.urlopen(request, timeout=10): return True

def main():
    os.umask(0o077)
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    with (REPORT_DIR/'monitor.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try: previous = read_json(REPORT_DIR/'report.json')
        except Exception: previous = {}
        result, transitions = report(collect(time.time()), previous, time.time())
        target = REPORT_DIR/'report.json'; temporary = REPORT_DIR/'report.tmp'
        with temporary.open('w') as stream: json.dump(result, stream, separators=(',', ':'), allow_nan=False)
        temporary.chmod(0o644)  # Fixed, sanitized metadata readable by the app's read-only mount.
        os.replace(temporary, target)
        for transition in transitions: print('control-usage operations ' + transition, flush=True)
        try: notify(transitions)
        except Exception as failure: print('control-usage operations alert not delivered: ' + type(failure).__name__, flush=True)
        print('control-usage operations status=' + result['status'], flush=True)

if __name__ == '__main__':
    try: main()
    except Exception:
        print('control-usage operations collection failed; report freshness will show unavailable', flush=True)
        raise SystemExit(1)
