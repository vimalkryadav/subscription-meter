#!/usr/bin/env python3
"""Encrypted off-site copies of completed database backups, through rclone.

Copies every completed backup that backup_database.py produced and whose dump
still matches its recorded SHA-256 (the integrity rule a restore drill checks
first) to ``archive:db-backups/<backup name>/``. ``archive:`` is an rclone crypt
remote, so Google Drive only ever stores ciphertext. Every upload is verified by
downloading it back through the crypt layer and hashing it.

Local backups are only read: this program never deletes, moves or rewrites them.
Off-site copies are retained indefinitely; this job never deletes them.

Private progress lives in <backup dir>/offsite-state.json, so reruns skip copies
that are already verified and retry the rest. The sanitized report
deploy/operations/offsite-backup.json (timestamps and counts only) feeds the
operations monitor.
"""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from time import sleep
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_database as backups

REMOTE = 'archive:db-backups'
STATE_NAME = 'offsite-state.json'
OFFSITE_MANIFEST = 'offsite-manifest.json'
# Stop starting new transfers after this long; the next run continues.
RUN_SECONDS = 5 * 3600
COOLDOWN_SECONDS = 10 * 60
# Google Drive often rejects multi-gigabyte uploads part-way, so large dumps are sent as <name>.dump.part000, ...
PART_BYTES = 256 * 1024**2
PART_ATTEMPTS = 5
RCLONE_PACING_FLAGS = ['--drive-chunk-size=256M', '--tpslimit=2', '--tpslimit-burst=2', '--low-level-retries=10']


class VerificationError(RuntimeError):
    """The copy read back from the remote does not match the local checksum."""


def now():
    return backups.now()


def report_path():
    return backups.REPORT.with_name('offsite-backup.json')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def rclone(args, deadline, data=None, capture=False):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('Off-site run time budget exhausted')
    # rclone's own diagnostics (names of backup files, transfer errors) go to the journal.
    binary = os.environ.get('CONTROL_USAGE_RCLONE', 'rclone')
    result = subprocess.run([binary, *RCLONE_PACING_FLAGS, *args], input=data,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                            timeout=remaining, check=True)
    return result.stdout.decode() if capture else None


def remote_hash(path, deadline):
    """SHA-256 of the plaintext, downloaded back through the crypt remote (crypt stores no hashes)."""
    lines = rclone(['hashsum', 'sha256', '--download', path], deadline, capture=True).split('\n')
    hashes = [line.split()[0] for line in lines if line.strip()]
    if len(hashes) != 1 or not re.fullmatch('[0-9a-f]{64}', hashes[0]):
        raise VerificationError('Unexpected remote hash output')
    return hashes[0]


def remote_matches(folder, expected, deadline):
    # Small files first, so a missing copy is found before downloading the dump.
    for name in sorted(expected, key=lambda n: '.dump' in n):
        try:
            if remote_hash(folder + '/' + name, deadline) != expected[name]:
                return False
        except (subprocess.CalledProcessError, VerificationError):
            return False
    return True


def load_state(store):
    try:
        state = json.loads((store / STATE_NAME).read_text())
        if isinstance(state, dict) and isinstance(state.get('backups'), dict):
            return state
    except FileNotFoundError:
        pass
    except ValueError:
        raise RuntimeError('Off-site state is unreadable; review it before retrying') from None
    return {'schemaVersion': 1, 'backups': {}}


def save_state(store, state):
    backups.write_json(store / STATE_NAME, state)


def created_at(name, meta):
    if isinstance(meta.get('createdAt'), str):
        return meta['createdAt']
    return datetime.strptime(name[7:23], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc).isoformat()


def locally_verified(archive, meta):
    """The same integrity rule restore() applies before any drill: the dump matches its manifest checksum."""
    if archive.is_symlink() or not re.fullmatch('[0-9a-f]{64}', str(meta.get('sha256', ''))):
        return False
    if 'bytes' in meta and archive.stat().st_size != meta['bytes']:
        return False
    with archive.open('rb') as handle:
        if handle.read(5) != b'PGDMP':
            return False
    return backups.digest(archive) == meta['sha256']


def remote_files(name, archive, manifest_bytes, meta):
    """Deterministic off-site files, so a rerun can tell whether an earlier upload already completed."""
    offsite = {'schemaVersion': 1, 'name': name, 'size': archive.stat().st_size, 'sha256': meta['sha256'],
               'created_at': created_at(name, meta), 'source_path': str(archive),
               'restore_verified_at': meta.get('verifiedAt'), 'manifest_sha256': sha256(manifest_bytes)}
    offsite_bytes = (json.dumps(offsite, indent=2, sort_keys=True) + '\n').encode()
    return {name + '.json': manifest_bytes, OFFSITE_MANIFEST: offsite_bytes}


def parts(archive):
    """Numbered pieces that concatenate back to the dump. One is held in memory at a time."""
    with archive.open('rb') as source:
        for number in range(1000):
            chunk = source.read(PART_BYTES)
            if not chunk:
                return
            yield f'{archive.name}.part{number:03d}', chunk
    raise RuntimeError('The dump needs too many parts')


def upload_parts(archive, folder, resume, deadline):
    """Send and read back each part, retrying only the one that failed. Returns the verified part count."""
    count = 0
    for file, chunk in parts(archive):
        expected = {file: sha256(chunk)}
        if not (resume and remote_matches(folder, expected, deadline)):
            for attempt in range(1, PART_ATTEMPTS + 1):
                try:
                    rclone(['rcat', folder + '/' + file], deadline, data=chunk)
                    if remote_matches(folder, expected, deadline):
                        break
                    raise VerificationError('Remote part differs from the local backup')
                except (subprocess.CalledProcessError, VerificationError):
                    if attempt == PART_ATTEMPTS:
                        raise
                    sleep(60 * attempt)
        count += 1
    return count


def upload(name, archive, manifest, entry, deadline):
    manifest_bytes = manifest.read_bytes()
    meta = json.loads(manifest_bytes)
    small = remote_files(name, archive, manifest_bytes, meta)
    expected = {name + '.dump': meta['sha256']}
    expected.update({file: sha256(body) for file, body in small.items()})
    folder = REMOTE + '/' + name
    if archive.stat().st_size > PART_BYTES:
        entry['parts'] = upload_parts(archive, folder, entry.get('attempts', 0) > 1, deadline)
        # The manifests go last: a copy without them is unfinished.
        for file, body in small.items():
            rclone(['rcat', folder + '/' + file], deadline, data=body)
        if not remote_matches(folder, {file: sha256(body) for file, body in small.items()}, deadline):
            raise VerificationError('Remote manifest differs from the local backup')
        return meta
    # An interrupted earlier run may already have finished the upload; then only verify.
    if not (entry.get('attempts', 0) > 1 and remote_matches(folder, expected, deadline)):
        # --ignore-times: a corrupt copy of the same size and age must still be replaced.
        rclone(['copyto', '--ignore-times', '--retries=5', '--retries-sleep=3m',
                str(archive), folder + '/' + name + '.dump'], deadline)
        for file, body in small.items():
            rclone(['rcat', folder + '/' + file], deadline, data=body)
        if not remote_matches(folder, expected, deadline):
            raise VerificationError('Remote copy differs from the local backup')
    return meta


def refresh_manifests(name, archive, manifest, deadline):
    """A later restore drill adds verifiedAt to the local manifest; mirror it without re-sending the dump."""
    manifest_bytes = manifest.read_bytes()
    meta = json.loads(manifest_bytes)
    small = remote_files(name, archive, manifest_bytes, meta)
    folder = REMOTE + '/' + name
    for file, body in small.items():
        rclone(['rcat', folder + '/' + file], deadline, data=body)
    if not remote_matches(folder, {file: sha256(body) for file, body in small.items()}, deadline):
        raise VerificationError('Remote manifest differs from the local manifest')
    return meta


def write_report(state, attempt_state, attempt_at):
    verified = [entry for entry in state['backups'].values() if entry.get('state') == 'verified']
    newest = max(verified, key=lambda entry: entry['createdAt'], default=None)
    # Fixed fields only: no paths, names, hashes or rclone output.
    backups.write_json(report_path(), {
        'schemaVersion': 1, 'generatedAt': now(), 'lastAttemptAt': attempt_at, 'lastAttemptState': attempt_state,
        'newestCopyCreatedAt': newest['createdAt'] if newest else None,
        'newestCopyVerifiedAt': newest['verifiedAt'] if newest else None,
        'verifiedCopies': len(verified),
        'failedCopies': sum(1 for entry in state['backups'].values() if entry.get('state') == 'failed')}, 0o644)


def run(store):
    deadline = time.monotonic() + RUN_SECONDS
    attempt_at = now()
    state = load_state(store)
    entries = state['backups']
    write_report(state, 'running', attempt_at)
    summary = {'uploaded': 0, 'alreadyOffsite': 0, 'failed': 0, 'localUnverified': 0}
    # Newest first: if Drive is slow, the most recent backup gets off the server first.
    archives = backups.completed_archives()
    for index, (manifest, archive, meta) in enumerate(reversed(archives), start=1):
        name = archive.stem
        entry = entries.get(name, {})
        if entry.get('state') == 'verified' and entry.get('sha256') == meta.get('sha256'):
            if meta.get('verifiedAt') and entry.get('restoreVerifiedAt') != meta['verifiedAt']:
                try:
                    refresh_manifests(name, archive, manifest, deadline)
                    entry['restoreVerifiedAt'] = meta['verifiedAt']
                except Exception as failure:
                    entry['lastError'] = type(failure).__name__
                    summary['failed'] += 1
                save_state(store, state)
            summary['alreadyOffsite'] += 1
            continue
        if not locally_verified(archive, meta):
            # Never copy an archive whose checksum no longer matches; local corruption is not a backup.
            entries[name] = dict(entry, state='local_unverified', checkedAt=now())
            save_state(store, state)
            summary['localUnverified'] += 1
            print('Skipped a local backup whose checksum does not match its manifest.', flush=True)
            continue
        entry = dict(entry, state='uploading', sha256=meta['sha256'], bytes=archive.stat().st_size,
                     createdAt=created_at(name, meta), attempts=entry.get('attempts', 0) + 1, lastAttemptAt=now())
        entries[name] = entry
        save_state(store, state)
        try:
            uploaded = upload(name, archive, manifest, entry, deadline)
            entry.update(state='verified', verifiedAt=now(), restoreVerifiedAt=uploaded.get('verifiedAt'))
            entry.pop('lastError', None)
            summary['uploaded'] += 1
        except Exception as failure:
            # The remote copy stays unverified and is re-sent by the next run; local files are untouched.
            entry.update(state='failed', lastError=type(failure).__name__)
            summary['failed'] += 1
        save_state(store, state)
        if entry['state'] == 'failed' and index < len(archives):
            if deadline - time.monotonic() <= COOLDOWN_SECONDS:
                break
            sleep(COOLDOWN_SECONDS)
    write_report(state, 'failed' if summary['failed'] else 'ok', attempt_at)
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.parse_args(argv)
    os.umask(0o077)
    store = backups.STORE
    if not store.is_dir() or store.is_symlink() or store.stat().st_uid != os.getuid():
        print('Backup directory is missing, a symlink, or not owned by the operator.')
        raise SystemExit(1)
    with (store / '.offsite.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('Off-site backup copy is already running.')
            return
        try:
            summary = run(store)
        except Exception as failure:
            try:
                write_report(load_state(store), 'failed', now())
            except Exception:
                pass
            print('Off-site backup copy failed (' + type(failure).__name__ + ').')
            raise SystemExit(1) from None
        print(json.dumps(summary))
        if summary['failed']:
            raise SystemExit(1)


if __name__ == '__main__':
    main()
