"""Run unittest with machine-readable counts; an empty/skipped group is failure."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

# Browser-only module runs in the dedicated browser-core group.
DISCOVER_EXCLUDED_MODULES = frozenset({'tests.test_infinite_canvas_ui_core'})
# Known heavier modules scheduled first so parallel shards finish together.
HEAVY_MODULES = (
    'tests.test_readiness_delivery',
    'tests.test_launcher',
    'tests.test_canvas_store_move_fast_path',
    'tests.test_reroll_cli_end_to_end',
    'tests.test_canvas_sync_contract',
    'tests.test_agent_api',
    'tests.test_agent_task_editing',
    'tests.test_main_account_integration',
)


class TimedTestResult(unittest.TextTestResult):
    """Collect bounded per-test timings for the public-safe readiness summary."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.test_durations = []

    def startTest(self, test):
        self._test_started = time.perf_counter()
        super().startTest(test)

    def stopTest(self, test):
        duration = max(0.0, time.perf_counter() - self._test_started)
        self.test_durations.append((test.id(), duration))
        super().stopTest(test)


def successful(result, require_no_skips=False):
    return (result.wasSuccessful() and result.testsRun > len(result.skipped)
            and (not require_no_skips or not result.skipped))


def failure_locations(result):
    locations = []
    for test, trace in result.failures + result.errors:
        if not re.fullmatch(r'[A-Za-z_][\w.]*', test.id()):
            continue
        frames = []
        for filename, line in re.findall(r'File "([^"]+)", line (\d+)', trace):
            path = Path(filename).resolve()
            if path.is_relative_to(ROOT) and path.is_file():
                frames.append({'test': test.id(), 'file': path.relative_to(ROOT).as_posix(), 'line': int(line)})
        if frames:
            locations.append(frames[-1])
    return locations


def _build_counts(result):
    skip_categories = Counter(
        'controlled performance environment required' if 'performance' in reason.lower() else
        'browser runs in dedicated required group' if 'IC_RUN_BROWSER_TESTS' in reason else
        'POSIX environment required' if 'POSIX' in reason else
        'other optional test; inspect its declared reason'
        for _, reason in result.skipped)
    slow_tests = [
        {'test': test, 'duration_seconds': round(duration, 3)}
        for test, duration in sorted(result.test_durations, key=lambda item: (-item[1], item[0]))[:20]
        if re.fullmatch(r'[A-Za-z_][\w.]*', test)
    ]
    return {
        'tests': result.testsRun,
        'skipped': len(result.skipped),
        'skip_categories': dict(skip_categories),
        'slow_tests': slow_tests,
        'failure_locations': failure_locations(result),
        'failed_tests': [
            test.id() for test, _ in result.failures + result.errors
            if re.fullmatch(r'[A-Za-z_][\w.]*', test.id())
        ],
        'failures': len(result.failures),
        'errors': len(result.errors),
    }


def _discover_modules():
    tests_dir = ROOT / 'tests'
    heavy_rank = {mod: idx for idx, mod in enumerate(HEAVY_MODULES)}
    files = sorted(
        tests_dir.glob('test_*.py'),
        key=lambda p: (heavy_rank.get(f'tests.{p.stem}', len(HEAVY_MODULES)), -p.stat().st_size, p.name),
    )
    modules = []
    for path in files:
        mod = f'tests.{path.stem}'
        if os.environ.get('IC_RUN_BROWSER_TESTS') != '1' and mod in DISCOVER_EXCLUDED_MODULES:
            continue
        modules.append(mod)
    return modules


def _run_worker_shard(shard):
    env = os.environ.copy()
    env.setdefault('INFINITE_CANVAS_FAST_TEST_KDF', '1')
    env.setdefault('IC_SKIP_PERFORMANCE_TESTS', '1')
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    completed = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), '--worker', *shard],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    counts = None
    for line in completed.stdout.splitlines():
        if line.startswith('READINESS_COUNTS='):
            counts = json.loads(line.split('=', 1)[1])
    if completed.returncode != 0:
        if completed.stderr:
            sys.stderr.write(completed.stderr)
    return completed.returncode, counts


def _run_parallel_discover():
    modules = _discover_modules()
    if not modules:
        print('READINESS_COUNTS=' + json.dumps({
            'tests': 0, 'skipped': 0, 'skip_categories': {},
            'slow_tests': [], 'failure_locations': [], 'failed_tests': [],
            'failures': 0, 'errors': 0,
        }))
        return 1
    max_workers_env = os.environ.get('READINESS_TEST_WORKERS')
    default_workers = min(os.cpu_count() or 4, 8)
    workers = max(1, min(int(max_workers_env) if max_workers_env else default_workers, len(modules)))
    shards = [[] for _ in range(workers)]
    for index, module in enumerate(modules):
        shards[index % workers].append(module)

    total_tests = 0
    total_skipped = 0
    total_failures = 0
    total_errors = 0
    skip_categories = Counter()
    failed_tests = []
    failure_locations_all = []
    slow_tests_all = []
    any_nonzero = False

    with ThreadPoolExecutor(max_workers=workers) as pool:
        for returncode, counts in pool.map(_run_worker_shard, shards):
            if returncode != 0:
                any_nonzero = True
            if not counts:
                any_nonzero = True
                continue
            total_tests += counts['tests']
            total_skipped += counts['skipped']
            total_failures += counts['failures']
            total_errors += counts['errors']
            skip_categories.update(counts.get('skip_categories', {}))
            failed_tests.extend(counts.get('failed_tests', []))
            failure_locations_all.extend(counts.get('failure_locations', []))
            slow_tests_all.extend(counts.get('slow_tests', []))

    slow_tests_all.sort(key=lambda item: (-item['duration_seconds'], item['test']))
    merged = {
        'tests': total_tests,
        'skipped': total_skipped,
        'skip_categories': dict(skip_categories),
        'slow_tests': slow_tests_all[:20],
        'failure_locations': failure_locations_all,
        'failed_tests': failed_tests,
        'failures': total_failures,
        'errors': total_errors,
    }
    print('READINESS_COUNTS=' + json.dumps(merged))
    ok = (not any_nonzero and total_failures == 0 and total_errors == 0 and total_tests > total_skipped)
    return 0 if ok else 1


def main():
    targets = sys.argv[1:]
    os.environ.setdefault('INFINITE_CANVAS_FAST_TEST_KDF', '1')
    if targets == ['discover']:
        return _run_parallel_discover()
    if targets and targets[0] == '--worker':
        loader = unittest.TestLoader()
        suite = loader.loadTestsFromNames(targets[1:])
        result = unittest.TextTestRunner(verbosity=0, resultclass=TimedTestResult).run(suite)
        print('READINESS_COUNTS=' + json.dumps(_build_counts(result)))
        return 0 if successful(result, False) else 1

    browser = targets == ['browser']
    if browser:
        executable = subprocess.check_output(
            ['node', '-e', "process.stdout.write(require('playwright').chromium.executablePath())"], text=True).strip()
        if not Path(executable).is_file():
            raise RuntimeError('locked Chromium executable is missing')
        os.environ['IC_BROWSER_BIN'] = executable
        os.environ['IC_RUN_BROWSER_TESTS'] = '1'
        if sys.platform == 'linux':
            os.environ['IC_BROWSER_NO_SANDBOX'] = '1'
        targets = ['tests.test_infinite_canvas_ui_core', 'tests.test_frontend_assets.FrontendAssetBrowserTests']
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromNames(targets)
    result = unittest.TextTestRunner(verbosity=1, resultclass=TimedTestResult).run(suite)
    print('READINESS_COUNTS=' + json.dumps(_build_counts(result)))
    return 0 if successful(result, browser) else 1


if __name__ == '__main__':
    sys.exit(main())
