import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DesktopConfigStore} from '../electron/config.mjs';
import {DEFAULT_UPDATE_INTERVAL, nextCheck, updateInterval, updateScheduler} from '../electron/updates.mjs';

const available = {status: 'available', latestVersion: '2026.12.14.2'};
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-schedule-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const clock = {time: Date.now()};
  const powerMonitor = new EventEmitter();
  const store = new DesktopConfigStore(directory);
  const calls = {check: 0, prompt: 0};
  const timers = {
    setTimeout: (run, ms) => (timers.startup = {run, ms}),
    setInterval: (run, ms) => (timers.periodic = {run, ms}),
    clearTimeout: () => { timers.startup = null; },
    clearInterval: () => { timers.periodic = null; },
  };
  const scheduler = updateScheduler({
    store, timers, powerMonitor, now: () => clock.time, env: {},
    check: () => { calls.check++; return available; },
    prompt: () => { calls.prompt++; },
    onError: error => { throw error; }, ...options,
  });
  scheduler.start();
  t.after(() => scheduler.stop());
  return {clock, powerMonitor, store, calls, timers, scheduler, directory};
}

test('startup, periodic and wake events respect the persisted due time; manual checks bypass it', async t => {
  const {store, calls, timers, scheduler, powerMonitor, clock, directory} = fixture(t);
  assert.equal(DEFAULT_UPDATE_INTERVAL, 12 * 60 * 60 * 1000);
  assert.equal(timers.startup.ms, 4000);
  assert.equal(timers.periodic, undefined);
  const due = clock.time + 200;
  store.update({updates: {next_check_at: due}});
  await timers.startup.run();
  await timers.periodic.run();
  powerMonitor.emit('resume');
  await tick();
  assert.equal(calls.check, 0);
  clock.time = due;
  powerMonitor.emit('resume');
  powerMonitor.emit('resume');
  await timers.periodic.run();
  assert.deepEqual(calls, {check: 1, prompt: 1});
  assert.equal(new DesktopConfigStore(directory).value.updates.next_check_at, due + DEFAULT_UPDATE_INTERVAL);
  await scheduler.run(true);
  assert.deepEqual(calls, {check: 2, prompt: 2});
  clock.time += DEFAULT_UPDATE_INTERVAL;
  await timers.periodic.run();
  assert.deepEqual(calls, {check: 3, prompt: 3});
  scheduler.stop();
  assert.equal(powerMonitor.listenerCount('resume'), 0);
  assert.equal(timers.periodic, null);
  assert.equal(timers.startup, null);
});

test('concurrent manual and automatic checks merge one request and one dialog through dismissal', async t => {
  const network = Promise.withResolvers();
  const dialog = Promise.withResolvers();
  let requests = 0;
  let prompts = 0;
  const {scheduler} = fixture(t, {
    check: () => { requests++; return network.promise; },
    prompt: () => { prompts++; return dialog.promise; },
  });
  const initial = scheduler.run();
  assert.equal(initial, scheduler.run(true));
  network.resolve({status: 'no-release'});
  await tick();
  assert.equal(initial, scheduler.run(true));
  assert.deepEqual([requests, prompts], [1, 1]);
  dialog.resolve();
  await initial;
  assert.deepEqual([requests, prompts], [1, 1]);
  await scheduler.run(true);
  assert.deepEqual([requests, prompts], [2, 2]);
});

test('remind later sets a timestamp; skipping suppresses only that version and only automatic prompts', async t => {
  let result = available;
  const prompts = [];
  const {scheduler, clock, store, directory} = fixture(t, {
    check: () => result, env: {REROLL_DESKTOP_UPDATE_INTERVAL_MS: '5000'},
    prompt: update => { prompts.push(update.latestVersion); return prompts.length === 1 ? 'later' : 'skip'; },
  });
  await scheduler.run();
  assert.equal(new DesktopConfigStore(directory).value.updates.remind_after, clock.time + 5000);
  store.update({updates: {next_check_at: null}});
  await scheduler.run();
  assert.equal(prompts.length, 1);
  clock.time += 5000;
  await scheduler.run();
  assert.equal(prompts.length, 2);
  assert.equal(store.value.updates.dismissed_version, available.latestVersion);
  assert.equal(store.value.updates.remind_after, null);
  clock.time += 5000;
  await scheduler.run();
  assert.equal(prompts.length, 2);
  await scheduler.run(true);
  assert.equal(prompts.length, 3);
  result = {...available, latestVersion: '2026.12.14.3'};
  clock.time += 5000;
  await scheduler.run();
  assert.equal(prompts.at(-1), result.latestVersion);
});

test('failures back off, respect rate-limit deadlines and recover without discarding trusted release history', async t => {
  const error = {status: 'error', errorCode: 'NETWORK'};
  let result = error;
  const {store, clock, scheduler, calls} = fixture(t, {check: () => result});
  const pin = {version: available.latestVersion, sha256: 'a'.repeat(64)};
  store.update({updates: {verified_release: pin}});
  await scheduler.run();
  const first = store.value.updates.next_check_at - clock.time;
  assert.equal(first, 900000);
  assert.equal(calls.prompt, 0);
  clock.time += first;
  await scheduler.run();
  assert.equal(store.value.updates.next_check_at, clock.time + 2 * first);
  result = {...error, errorCode: 'RATE_LIMITED', retryAt: clock.time + 2 * 3600000};
  await scheduler.run(true);
  assert.equal(store.value.updates.next_check_at, result.retryAt);
  assert.equal(calls.prompt, 1);
  result = {status: 'no-release'};
  await scheduler.run(true);
  assert.deepEqual(store.value.updates.verified_release, pin);
  assert.equal(store.value.updates.failure_count, 0);
  assert.equal(nextCheck(error, {failure_count: 10}, clock.time, DEFAULT_UPDATE_INTERVAL).next_check_at,
    clock.time + DEFAULT_UPDATE_INTERVAL);
});

test('checks can be disabled and timers reject invalid environment overrides', async t => {
  const {scheduler, powerMonitor, timers, calls} = fixture(t, {env: {REROLL_DESKTOP_DISABLE_UPDATE_CHECK: '1'}});
  assert.equal(powerMonitor.listenerCount('resume'), 0);
  assert.equal(timers.startup, undefined);
  assert.equal(timers.periodic, undefined);
  await scheduler.run(true);
  assert.deepEqual(calls, {check: 0, prompt: 0});
  for (const value of ['0', '-1', 'NaN', 'Infinity', '0.5', '604800001']) {
    assert.equal(updateInterval({REROLL_DESKTOP_UPDATE_INTERVAL_MS: value}), DEFAULT_UPDATE_INTERVAL);
  }
});

test('stopping while a request is pending aborts it and prevents a late prompt or config write', async t => {
  const started = Promise.withResolvers();
  const {scheduler, store, calls} = fixture(t, {check: signal => new Promise(resolve => {
    started.resolve();
    signal.addEventListener('abort', () => resolve(available));
  })});
  const pending = scheduler.run(true);
  await started.promise;
  scheduler.stop();
  await pending;
  assert.equal(calls.prompt, 0);
  assert.equal(store.value.updates.next_check_at, null);
});

test('switching to host invalidates a pending member result and bypasses the twelve-hour due time', async t => {
  const stale = Promise.withResolvers();
  let role = 'member';
  let memberSignal;
  const seen = [];
  const {scheduler, store, clock, calls} = fixture(t, {
    check: signal => {
      seen.push(role);
      if (role === 'host') return available;
      memberSignal = signal;
      return stale.promise;
    },
  });
  store.update({updates: {next_check_at: clock.time + DEFAULT_UPDATE_INTERVAL}});
  const pending = scheduler.run(true);
  await tick();
  role = 'host';
  await scheduler.roleChanged();
  assert.equal(memberSignal.aborted, true);
  stale.resolve({status: 'error', errorCode: 'NETWORK'});
  await pending;
  assert.deepEqual(seen, ['member', 'host']);
  assert.equal(calls.prompt, 1);
  assert.equal(store.value.updates.failure_count, 0);
});

test('a quarantined version never prompts or downloads, including during role changes', async t => {
  const {scheduler, calls} = fixture(t, {check: () => ({...available, status: 'quarantined'})});
  await scheduler.run(true);
  await scheduler.roleChanged();
  assert.equal(calls.prompt, 0);
});
