#!/usr/bin/env python3
"""Remove the worktrees of ended dsh-superagent Tickets.

A Ticket's directory is a git worktree of the deployment's clone; ended Tickets keep theirs until
a person removes them. This reads a profile's orchestrator database and, for each ended Ticket,
removes its directory only when that directory is still a registered worktree of its clone. It is
a dry run unless --apply is given, never removes the clone's own worktree, and leaves anything it
cannot verify alone. Branches are kept, so the work and its remote branch remain available.
"""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys


def git(*arguments, cwd):
    """Run git in `cwd` and return the completed process without raising."""
    return subprocess.run(['git', *arguments], cwd=cwd, capture_output=True, text=True)


def worktree_root(path):
    """Return the clone `path` belongs to, or None when it is not a git worktree."""
    common = git('rev-parse', '--path-format=absolute', '--git-common-dir', cwd=path)
    return Path(common.stdout.strip()).parent if common.returncode == 0 else None


def registered(main):
    """Return the absolute worktree paths git records for the clone `main`, the clone itself first."""
    listed = git('worktree', 'list', '--porcelain', cwd=main)
    entries = [line[len('worktree '):] for line in listed.stdout.splitlines() if line.startswith('worktree ')]
    return [Path(entry).resolve() for entry in entries]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', default=os.environ.get('DSH_SUPERAGENT_PROFILE') or 'superagent',
                        help='DSH profile whose Tickets are cleaned; its state directory is read.')
    parser.add_argument('--state-dir', help='Directory holding orchestrator.sqlite; default $DSH_HOME/state/<profile>.')
    parser.add_argument('--apply', action='store_true', help='Remove the worktrees; without it, report only.')
    args = parser.parse_args(argv)
    state_dir = Path(args.state_dir) if args.state_dir else Path(os.environ.get('DSH_HOME') or Path.home() / '.dsh') / 'state' / args.profile
    database = state_dir / 'orchestrator.sqlite'
    if not database.is_file():
        parser.error(f'no orchestrator database at {database}')
    with sqlite3.connect(f'file:{database}?mode=ro', uri=True) as connection:
        tickets = [json.loads(value) for (value,) in connection.execute('select value from ticket')]
    ended = [ticket for ticket in tickets if ticket.get('ended')]
    if not ended:
        print('No ended Tickets.')
        return 0
    code = 0
    for ticket in ended:
        directory = (ticket.get('execution') or {}).get('directory') or ''
        name = ticket.get('id') or ticket.get('title') or '?'
        if not directory:
            print(f'skip {name}: it has no execution directory')
            continue
        path = Path(directory).resolve()
        if not path.is_dir():
            print(f'skip {path}: it is not present')
            continue
        main = worktree_root(path)
        if main is None:
            print(f'skip {path}: it is not a git worktree')
            continue
        entries = registered(main)
        if not entries or entries[0] == path:
            print(f'skip {path}: it is the clone itself')
            continue
        if path not in entries[1:]:
            print(f'skip {path}: it is not registered as a worktree of {main}')
            continue
        if not args.apply:
            print(f'would remove {path}')
            continue
        removed = git('worktree', 'remove', '--force', str(path), cwd=main)
        if removed.returncode == 0:
            print(f'removed {path}')
        else:
            code = 1
            print(f'failed to remove {path}: {removed.stderr.strip()}', file=sys.stderr)
    return code


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, sqlite3.Error, json.JSONDecodeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
