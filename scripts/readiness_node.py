"""Run every package-declared Node contract concurrently, collecting independent failures."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path


def _run_one(command):
    completed = subprocess.run(command, check=False, capture_output=True, text=True)
    return command[1], completed.returncode, completed.stdout, completed.stderr


def main():
    script = json.loads(Path('package.json').read_text())['scripts']['test:node-contracts']
    commands = [shlex.split(command.strip()) for command in script.split('&&')]
    if not commands or any(len(command) != 2 or command[0] != 'node' for command in commands):
        raise ValueError('Node inventory must contain explicit node test entry points')
    workers = max(1, min(os.cpu_count() or 4, 8, len(commands)))
    failures = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for target, returncode, stdout, stderr in pool.map(_run_one, commands):
            if returncode != 0:
                failures += 1
                sys.stderr.write(f'FAILED: {target} (exit {returncode})\n')
                if stdout:
                    sys.stderr.write(stdout)
                if stderr:
                    sys.stderr.write(stderr)
    print('READINESS_COUNTS=' + json.dumps({'tests': len(commands), 'skipped': 0, 'failures': failures, 'errors': 0}))
    return int(failures != 0)


if __name__ == '__main__':
    sys.exit(main())
