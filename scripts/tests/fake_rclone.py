#!/usr/bin/env python3
"""A local stand-in for rclone in tests: `archive:` maps to $FAKE_RCLONE_ROOT; no other remote exists.

Supports `copy SRC DST` (directories, as the archive scripts use it), `lsf DIR`, and `--immutable`.
FAKE_RCLONE_CORRUPT=<text> flips the last byte of every downloaded file whose name contains <text>.
Every invocation is appended to $FAKE_RCLONE_LOG when set.
"""
import os
from pathlib import Path
import shutil
import sys

VALUED = {'--retries', '--low-level-retries', '--config'}


def main(argv):
    root = Path(os.environ['FAKE_RCLONE_ROOT'])
    if os.environ.get('FAKE_RCLONE_LOG'):
        with open(os.environ['FAKE_RCLONE_LOG'], 'a') as log:
            log.write(' '.join(argv) + '\n')
    args, flags, skip = [], set(), False
    for arg in argv:
        if skip:
            skip = False
        elif arg in VALUED:
            skip = True
        elif arg.startswith('--'):
            flags.add(arg)
        else:
            args.append(arg)

    def path(spec):
        if spec.startswith('archive:'):
            return root / spec[len('archive:'):], True
        if ':' in spec.split('/')[0]:
            print('unknown remote', file=sys.stderr)
            raise SystemExit(5)
        return Path(spec), False

    if args[0] == 'copy':
        (source, source_remote), (target, _) = path(args[1]), path(args[2])
        if not source.is_dir():
            print('directory not found', file=sys.stderr)
            return 3
        target.mkdir(parents=True, exist_ok=True)
        for item in sorted(source.iterdir()):
            destination = target / item.name
            if '--immutable' in flags and destination.exists() and destination.read_bytes() != item.read_bytes():
                return 1
            shutil.copyfile(item, destination)
            corrupt = os.environ.get('FAKE_RCLONE_CORRUPT')
            if source_remote and corrupt and corrupt in item.name:
                data = bytearray(destination.read_bytes())
                data[-1] ^= 0xFF
                destination.write_bytes(bytes(data))
        return 0
    if args[0] == 'lsf':
        folder, _ = path(args[1])
        for item in sorted(folder.iterdir()) if folder.is_dir() else []:
            print(item.name + ('/' if item.is_dir() else ''))
        return 0
    print('unsupported command', file=sys.stderr)
    return 2


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
