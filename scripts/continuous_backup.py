#!/usr/bin/env python3
"""Continuous database backup: every change reaches encrypted off-site storage within minutes.

control-usage-wal-receive.service streams the PostgreSQL write-ahead log into <store>/incoming.
``ship`` (every two minutes) copies finished segments to ``archive:db-wal/``, reads each copy back and
compares it, then moves the local file to <store>/shipped. ``base`` (weekly) adds a full physical copy
for the log to be replayed onto. ``verify`` (weekly) downloads the newest base and the log after it,
replays them in an isolated container and compares the row counts with the live database.

Off-site copies are never deleted. A local file is removed only when it is over three days old, and only after
its off-site copy is read back and compared once more. The newest base copy always stays. Reports hold
timestamps and counts only.
"""
import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import uuid
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_database as backups

STORE = Path(os.environ.get('CONTROL_USAGE_WAL_DIR', '/home/coder/control-usage-wal'))
REMOTE = 'archive:db-wal'
REMOTE_BASE = 'archive:db-base'
RECEIVER = 'control-usage-wal-receive'
SEGMENT = re.compile(r'([0-9A-F]{16})[0-9A-F]{8}\.gz|[0-9A-F]{8}\.history(\.gz)?')
BASE = re.compile(r'base-\d{8}T\d{6}Z')
MAX_FILES = 200
# Approved by the owner on 2026-12-25 for local copies that are verified off-site.
KEEP_LOCAL_SECONDS = 3 * 86400
# Google Drive often rejects multi-gigabyte uploads part-way; small parts are retried one at a time.
PART_BYTES = 256 * 1024**2
COUNTS = "SELECT (SELECT count(*) FROM requests)||'|'||(SELECT count(*) FROM members)||'|'||(SELECT count(*) FROM routing_deployments)"


def report_path():
    return backups.REPORT.with_name('wal-backup.json')


def update_report(**values):
    try:
        data = json.loads(report_path().read_text())
    except (FileNotFoundError, ValueError):
        data = {}
    data.update(values, schemaVersion=1, generatedAt=backups.now())
    backups.write_json(report_path(), data, 0o644)


def rclone(*args, timeout=3600):
    subprocess.run([os.environ.get('CONTROL_USAGE_RCLONE', 'rclone'), '--tpslimit=4', '--low-level-retries=10', *args],
                   check=True, stdout=subprocess.DEVNULL, timeout=timeout)


def system_id(container):
    value = backups.sql(container, 'SELECT system_identifier FROM pg_control_system();').strip()
    if not re.fullmatch(r'\d{10,20}', value):
        raise RuntimeError('Unexpected database identity')
    return value


def finished(folder):
    """Completed segments, oldest first. The receiver renames a file only after flushing it."""
    return sorted(p for p in folder.iterdir() if SEGMENT.fullmatch(p.name) and p.is_file() and not p.is_symlink())


def group(name):
    match = SEGMENT.fullmatch(name)
    return match.group(1) or 'history'


def copy_verified(source, names, target):
    """Upload these files, then read every one back through the encryption layer and compare."""
    listing = STORE / ('.files-' + uuid.uuid4().hex)
    listing.write_text(''.join(name + '\n' for name in names))
    try:
        rclone('copy', '--no-traverse', '--drive-chunk-size=64M', '--retries=8', '--retries-sleep=1m', '--files-from=' + str(listing), str(source), target, timeout=4 * 3600)
        rclone('check', '--one-way', '--download', '--files-from=' + str(listing), str(source), target, timeout=4 * 3600)
    finally:
        listing.unlink()


def ship(identity):
    incoming = STORE / 'incoming'
    files = finished(incoming)
    shipped = STORE / 'shipped' / identity
    pending = [p for p in files if not (shipped / group(p.name) / p.name).exists()]
    batches = {}
    for path in pending[:MAX_FILES]:
        batches.setdefault(group(path.name), []).append(path)
    sent = 0
    newest = None
    for key, paths in batches.items():
        copy_verified(incoming, [p.name for p in paths], f'{REMOTE}/{identity}/{key}')
        folder = shipped / key
        folder.mkdir(parents=True, exist_ok=True)
        for path in paths:
            newest = max(newest or 0, path.stat().st_mtime)
            os.link(path, folder / path.name)
            sent += 1
    # The receiver resumes from its newest finished file, so that one stays; the others remain in shipped/.
    for path in files[:-1]:
        if (shipped / group(path.name) / path.name).exists():
            path.unlink()
    values = {'lastAttemptState': 'ok', 'lastSuccessAt': backups.now(), 'waiting': max(0, len(pending) - MAX_FILES)}
    if newest:
        values['newestChangeAt'] = datetime.fromtimestamp(newest, timezone.utc).isoformat()
    update_report(**values)
    return sent


def compare_offsite(folder, names, target):
    """Raise unless every named file reads back from off-site storage identical to the local one."""
    listing = STORE / ('.files-' + uuid.uuid4().hex)
    listing.write_text(''.join(name + '\n' for name in names))
    try:
        rclone('check', '--one-way', '--download', '--files-from=' + str(listing), str(folder), target, timeout=4 * 3600)
    finally:
        listing.unlink()


def clean_local(identity):
    """Free local space held by old files whose off-site copies still match."""
    cutoff = time.time() - KEEP_LOCAL_SECONDS
    removed = 0
    shipped = STORE / 'shipped' / identity
    for folder in sorted(shipped.iterdir()) if shipped.is_dir() else []:
        old = [p for p in finished(folder) if p.stat().st_mtime < cutoff]
        if old:
            compare_offsite(folder, [p.name for p in old], f'{REMOTE}/{identity}/{folder.name}')
            for path in old:
                path.unlink()
                removed += 1
    bases = sorted(p for p in (STORE / 'base').glob('base-*') if BASE.fullmatch(p.name) and (p / 'offsite.json').is_file())
    for folder in bases[:-1]:
        if folder.stat().st_mtime >= cutoff or json.loads((folder / 'offsite.json').read_text()).get('identity') != identity:
            continue
        names = sorted(p.name for p in folder.iterdir() if p.name != 'offsite.json')
        compare_offsite(folder, names, f'{REMOTE_BASE}/{identity}/{folder.name}')
        for name in [*names, 'offsite.json']:
            (folder / name).unlink()
            removed += 1
        folder.rmdir()
    return removed


def split(path):
    """Replace a large file with numbered parts (<name>.part000, ...) that concatenate back to it."""
    if path.stat().st_size <= PART_BYTES:
        return
    with path.open('rb') as source:
        for number in range(10000):
            chunk = source.read(PART_BYTES)
            if not chunk:
                break
            with path.with_name(f'{path.name}.part{number:03d}').open('xb') as part:
                part.write(chunk)
                part.flush()
                os.fsync(part.fileno())
    if sum(p.stat().st_size for p in path.parent.glob(path.name + '.part*')) != path.stat().st_size:
        raise RuntimeError('Parts do not add up to the original file')
    path.unlink()


def base_backup(container, image, identity):
    name = 'base-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    folder = STORE / 'base'
    folder.mkdir(exist_ok=True)
    (folder / name).mkdir(mode=0o700)
    backups.docker(['run', '--rm', '--name', 'control-usage-' + name.lower(), '--network', 'container:' + container,
                    '--user', f'{os.getuid()}:{os.getgid()}', '--memory', '512m', '--cpus', '1.5',
                    '--mount', f'type=bind,src={(folder / name).resolve()},dst=/out', '--entrypoint', 'pg_basebackup', image,
                    '-h', '127.0.0.1', '-U', 'meter', '-D', '/out', '-Ft', '-Z', 'gzip:1', '-X', 'stream', '-c', 'fast'],
                   stdout=subprocess.DEVNULL, timeout=3600)
    files = sorted(p.name for p in (folder / name).iterdir())
    if 'base.tar.gz' not in files or 'backup_manifest' not in files:
        raise RuntimeError('Physical copy is incomplete')
    for file in files:
        split(folder / name / file)
    # The manifest goes last: a base without one is unfinished and never restored from.
    files = sorted(p.name for p in (folder / name).iterdir() if p.name != 'backup_manifest')
    copy_verified(folder / name, files, f'{REMOTE_BASE}/{identity}/{name}')
    copy_verified(folder / name, ['backup_manifest'], f'{REMOTE_BASE}/{identity}/{name}')
    backups.write_json(folder / name / 'offsite.json', {'identity': identity, 'image': image, 'verifiedAt': backups.now()})
    update_report(lastBaseAt=backups.now())
    return name


def newest_base(identity):
    result = subprocess.run([os.environ.get('CONTROL_USAGE_RCLONE', 'rclone'), 'lsf', '-R', '--files-only', f'{REMOTE_BASE}/{identity}'],
                            check=True, stdout=subprocess.PIPE, text=True, timeout=120)
    names = sorted(n.split('/')[0] for n in result.stdout.split() if n.endswith('/backup_manifest') and BASE.fullmatch(n.split('/')[0]))
    if not names:
        raise RuntimeError('No off-site physical copy')
    return names[-1]


def verify(container, image, identity):
    """Restore only from the off-site copies and require every row that existed at the marker."""
    base = newest_base(identity)
    expected = backups.sql(container, COUNTS + ';').strip()
    # Hand over the segment that holds the marker, then wait until the regular job has shipped it.
    segment = backups.sql(container, 'SELECT pg_walfile_name(pg_switch_wal());').strip()
    if not re.fullmatch('[0-9A-F]{24}', segment):
        raise RuntimeError('Unexpected segment name')
    deadline = time.monotonic() + 900
    while not (STORE / 'shipped' / identity / segment[:16] / (segment + '.gz')).exists():
        if time.monotonic() > deadline:
            raise TimeoutError('The newest changes did not reach off-site storage')
        time.sleep(5)
    scratch = STORE / ('verify-' + uuid.uuid4().hex)
    scratch.mkdir()
    scratch.chmod(0o711)  # the container's postgres user must pass through it, whatever the umask
    name = 'control-usage-' + scratch.name
    try:
        rclone('copy', f'{REMOTE_BASE}/{identity}/{base}', str(scratch / 'base'), timeout=4 * 3600)
        since = (datetime.strptime(base[5:], '%Y%m%dT%H%M%SZ') - timedelta(hours=1)).strftime('%Y-%m-%dT%H:%M:%SZ')
        rclone('copy', '--max-age=' + since, f'{REMOTE}/{identity}', str(scratch / 'wal'), timeout=4 * 3600)
        size = sum(p.stat().st_size for p in (scratch / 'base').iterdir())
        if shutil.disk_usage(STORE).free < max(20 * 1024**3, size * 6):
            raise RuntimeError('Insufficient space to rehearse a restore')
        script = r'''set -eu
D=/scratch/data; mkdir -m 700 $D; cat /scratch/base/base.tar.gz* | tar -xzf - -C $D
mkdir -p $D/pg_wal; cat /scratch/base/pg_wal.tar.gz* | tar -xzf - -C $D/pg_wal
touch $D/recovery.signal; chown -R postgres:postgres $D /scratch/wal
exec gosu postgres postgres -D $D -c listen_addresses= -c archive_timeout=0 -c shared_buffers=128MB \
 -c timescaledb.max_background_workers=0 -c hot_standby=off \
 -c "restore_command=gunzip -c /scratch/wal/\$(echo %f | cut -c1-16)/%f.gz > %p"
'''
        backups.docker(['run', '-d', '--name', name, '--network', 'none', '--memory', '2g', '--cpus', '1.5',
                        '--label', 'dev.control-usage.restore-drill=true',
                        '--mount', f'type=bind,src={scratch.resolve()},dst=/scratch', '--entrypoint', 'sh', image, '-c', script],
                       stdout=subprocess.DEVNULL, timeout=90)
        deadline = time.monotonic() + 3 * 3600
        while True:
            state = subprocess.run(backups.docker_command(['exec', name, 'psql', '-XAtq', '-U', 'meter', '-d', 'meter', '-c',
                                                            'SELECT pg_is_in_recovery()']), capture_output=True, text=True, timeout=60)
            if state.stdout.strip() == 'f':
                break
            if backups.output(['inspect', '--format', '{{.State.Running}}', name]) != 'true' or time.monotonic() > deadline:
                # Startup messages name files and settings, never captured data; they go to the operator's journal only.
                subprocess.run(backups.docker_command(['logs', '--tail', '15', name]), timeout=60)
                raise RuntimeError('The restored database did not start')
            time.sleep(3)
        actual = backups.output(['exec', name, 'psql', '-XAtq', '-U', 'meter', '-d', 'meter', '-c', COUNTS])
        # Rows are only ever added, so the restored copy must hold at least what existed at the marker.
        if any(int(a) < int(e) for a, e in zip(actual.split('|'), expected.split('|'), strict=True)):
            raise RuntimeError('The restored database is missing rows')
    finally:
        subprocess.run(backups.docker_command(['rm', '-f', '-v', name]), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # The scratch copy belongs to the container's postgres user; empty it from a container of the same image.
        backups.clear_scratch(scratch, image)
        scratch.rmdir()
    update_report(lastRestoreAt=backups.now(), lastRestoreState='ok')
    return expected, actual


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('ship', 'base', 'verify', 'clean'))
    action = parser.parse_args(argv).action
    os.umask(0o077)
    if STORE.is_symlink() or not (STORE / 'incoming').is_dir():
        raise SystemExit('Continuous backup is not set up.')
    with (STORE / f'.{action}.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f'Continuous backup {action} is already running.')
            return
        try:
            container, image = backups.source()
            identity = system_id(container)
            if action == 'ship':
                print(f'Shipped and checked {ship(identity)} files.')
            elif action == 'clean':
                print(f'Removed {clean_local(identity)} old local files that are verified off-site.')
            elif action == 'base':
                print('Stored and checked ' + base_backup(container, image, identity))
            else:
                expected, actual = verify(container, image, identity)
                print(f'Restore from off-site copies passed. Live at marker {expected}; restored {actual}.')
        except Exception as failure:
            if action == 'ship':
                update_report(lastAttemptState='failed')
            elif action == 'verify':
                update_report(lastRestoreState='failed')
            detail = str(failure) if isinstance(failure, (RuntimeError, TimeoutError)) else type(failure).__name__
            print(f'Continuous backup {action} failed: {detail}')
            raise SystemExit(1) from None


if __name__ == '__main__':
    main()
