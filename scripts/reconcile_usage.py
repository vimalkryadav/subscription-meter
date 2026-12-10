#!/usr/bin/env python3
"""Rebuild usage for named interrupted requests from their captured responses.

Runs dev.subscriptionmeter.reconcile.UsageReconcileMain in a one-off container made from the
serving release's image (compose service usage-reconcile). Request ids are the UUIDs found in
--ids-file (log lines are fine) plus each --request-id; rows are never selected by state alone.
Default is a dry run that changes nothing; --apply writes, one transaction per request, only
to requests still interrupted with no usage, and records each change in request_reconciliations.
"""
import argparse
import json
import sys

import blue_green as deploy

MAIN = 'dev.subscriptionmeter.reconcile.UsageReconcileMain'


def command(request_ids, apply, use_stdin):
    args = ['run', '--rm', '--no-deps', '-T', 'usage-reconcile']
    if apply:
        args.append('--apply')
    if use_stdin:
        args += ['--ids-file', '-']
    for request_id in request_ids:
        args += ['--request-id', request_id]
    return args


def environment(manifest):
    env = deploy.release_env(manifest)
    active = manifest.get('active')
    if active not in ('blue', 'green'):
        raise RuntimeError('Unknown serving slot')
    image = manifest['slots'][active]['image']
    if not deploy.is_immutable_image(image):
        raise RuntimeError('Serving release image is not pinned')
    env['RECONCILE_IMAGE'] = image
    return env


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--ids-file', help='File whose UUIDs are the request ids (other text is ignored)')
    parser.add_argument('--request-id', action='append', default=[], help='A request id; repeatable')
    parser.add_argument('--apply', action='store_true', help='Write the derived usage; default only reports')
    args = parser.parse_args(argv)
    if not args.ids_file and not args.request_id:
        parser.error('pass --ids-file or --request-id')
    ids_text = None
    if args.ids_file:
        with open(args.ids_file, encoding='utf-8', errors='replace') as handle:
            ids_text = handle.read()
    manifest = json.loads((deploy.STATE / 'release.json').read_text())
    deploy.compose(command(args.request_id, args.apply, ids_text is not None), environment(manifest), input=ids_text)


if __name__ == '__main__':
    sys.exit(main())
