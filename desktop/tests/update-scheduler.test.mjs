import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DesktopConfigStore} from '../electron/config.mjs';
import {DEFAULT_UPDATE_INTERVAL, nextCheck, shouldCheckOnStartup, updateInterval, updateScheduler} from '../electron/updates.mjs';

const available = {status: 'available', latestVersion: '2026.12.14.2'};
const tick = () => new Promise(resolve => setImmediate(resolve));
const localTime = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function fixture(t, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-schedule-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const clock = {time: localTime(14, 9)};
  t.mock.method(Date, 'now', () => clock.time);
  const powerMonitor = new EventEmitter();
  const calls = {check: 0, prompt: 0};
  const timers = {
    setTimeout: (run, ms) => (timers.startup = {run, ms}),
    setInterval: (run, ms) => (timers.periodic = {run, ms}),
    clearTimeout: () => { timers.startup = null; },
    clearInterval: () => { timers.periodic = null; },
  };
  let scheduler;
  function restart() {
    scheduler?.stop();
    const store = new DesktopConfigStore(directory);
    scheduler = updateScheduler({
      store, timers, powerMonitor, now: () => clock.time, env: {},
      check: () => { calls.check++; return available; },
      prompt: () => { calls.prompt++; },
      onError: error => { throw error; }, ...options,
    });
    scheduler.start();
    return {clock, powerMonitor, store, calls, timers, scheduler, directory, restart};
  }
  t.after(() => scheduler.stop());
  return restart();
}

test('same-day startup, periodic and wake events respect the persisted due time; manual checks bypass it', async t => {
  const {store, calls, timers, scheduler, powerMonitor, clock, directory} = fixture(t);
  assert.equal(DEFAULT_UPDATE_INTERVAL, 12 * 60 * 60 * 1000);
  assert.equal(timers.startup.ms, 4000);
  assert.equal(timers.periodic, undefined);
  const due = clock.time + 200;
  store.update({updates: {last_check_date: '2026-12-14', next_check_at: due}});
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

test('only startup checks early on a new local day and subsequent launches reuse the saved day', async t => {
  const {clock, store, calls, timers, powerMonitor, restart} = fixture(t);
  clock.time = localTime(14, 23);
  await timers.startup.run();
  assert.equal(store.value.updates.last_check_date, '2026-12-14');
  assert.equal(store.value.updates.next_check_at, localTime(15, 11));

  clock.time = localTime(15, 9);
  await timers.periodic.run();
  powerMonitor.emit('resume');
  await tick();
  assert.equal(calls.check, 1);
  const morning = restart();
  assert.equal(timers.startup.ms, 4000);
  assert.equal(calls.check, 1);
  clock.time += timers.startup.ms;
  await timers.startup.run();
  assert.equal(calls.check, 2);
  assert.equal(morning.store.value.updates.last_check_date, '2026-12-15');
  assert.equal(morning.store.value.updates.next_check_at, clock.time + DEFAULT_UPDATE_INTERVAL);

  clock.time = localTime(15, 10);
  restart();
  await timers.startup.run();
  assert.equal(calls.check, 2);
  clock.time = localTime(15, 21, 1);
  await timers.periodic.run();
  assert.equal(calls.check, 3);
  clock.time = localTime(16, 0, 5);
  const tomorrow = restart();
  await timers.startup.run();
  assert.equal(calls.check, 4);
  assert.equal(tomorrow.store.value.updates.last_check_date, '2026-12-16');
});

test('a missing or future check date cannot suppress startup or cause repeated same-day requests', async t => {
  const {clock, calls, timers, store, restart} = fixture(t);
  store.update({updates: {next_check_at: clock.time + DEFAULT_UPDATE_INTERVAL}});
  await timers.startup.run();
  assert.equal(calls.check, 1);
  clock.time = localTime(13, 23);
  const previousDay = restart();
  assert.equal(previousDay.store.value.updates.last_check_date, null);
  await timers.startup.run();
  assert.equal(calls.check, 2);
  restart();
  await timers.startup.run();
  assert.equal(calls.check, 2);
});

for (const event of ['periodic', 'resume']) {
  test(`${event} checks at twelve hours on the same day`, async t => {
    const {clock, calls, timers, powerMonitor, store} = fixture(t);
    const trigger = async () => {
      if (event === 'periodic') return timers.periodic.run();
      powerMonitor.emit('resume');
      await tick();
    };
    await timers.startup.run();
    clock.time = localTime(14, 21) - 1;
    await trigger();
    assert.equal(calls.check, 1);
    clock.time++;
    await trigger();
    assert.equal(calls.check, 2);
    assert.equal(store.value.updates.last_check_date, '2026-12-14');
  });
}

test('the startup timer reuses a finished check or joins an in-flight request during its delay', async t => {
  const pending = Promise.withResolvers();
  let requests = 0;
  const {calls, scheduler, timers, restart, powerMonitor, clock} = fixture(t, {
    check: () => ++requests === 1 ? available : pending.promise,
  });
  await scheduler.run(true);
  await timers.startup.run();
  assert.equal(requests, 1);

  clock.time = localTime(15, 9);
  const next = restart();
  powerMonitor.emit('resume');
  await tick();
  const joined = timers.startup.run();
  assert.equal(joined, next.scheduler.run(true));
  pending.resolve(available);
  await joined;
  assert.equal(requests, 2);
  assert.equal(calls.prompt, 2);
});

test('a request crossing midnight records its completion day and avoids another check on restart', async t => {
  const network = Promise.withResolvers();
  const {clock, timers, store, restart, calls} = fixture(t, {check: () => network.promise});
  clock.time = localTime(15, 0) - 1;
  const started = timers.startup.run();
  await tick();
  clock.time++;
  network.resolve(available);
  await started;
  assert.equal(store.value.updates.last_check_date, '2026-12-15');
  restart();
  await timers.startup.run();
  assert.equal(calls.prompt, 1);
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

test('an early startup preserves the reminder deadline and a skipped version stays silent across days', async t => {
  let prompts = 0;
  const {clock, calls, timers, restart} = fixture(t, {prompt: () => ++prompts === 1 ? 'later' : 'skip'});
  clock.time = localTime(14, 23);
  await timers.startup.run();
  clock.time = localTime(15, 9);
  const {store} = restart();
  await timers.startup.run();
  assert.deepEqual([calls.check, prompts], [2, 1]);
  assert.equal(store.value.updates.remind_after, localTime(15, 11));
  assert.equal(store.value.updates.next_check_at, localTime(15, 11));
  clock.time = localTime(15, 11);
  await timers.periodic.run();
  assert.deepEqual([calls.check, prompts], [3, 2]);
  assert.equal(store.value.updates.dismissed_version, available.latestVersion);
  clock.time = localTime(16, 0, 5);
  restart();
  await timers.startup.run();
  assert.deepEqual([calls.check, prompts], [4, 2]);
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

for (const errorCode of ['NETWORK', 'RATE_LIMITED']) {
  test(`${errorCode} backoff survives restarts and midnight until the retry deadline`, async t => {
    let requests = 0;
    const retryAt = localTime(15, 2);
    const {clock, timers, restart, store} = fixture(t, {
      check: () => ++requests === 1 ? {status: 'error', errorCode, retryAt} : available,
    });
    clock.time = localTime(14, 23, 55);
    await timers.startup.run();
    const due = errorCode === 'NETWORK' ? localTime(15, 0, 10) : retryAt;
    assert.equal(store.value.updates.next_check_at, due);
    assert.equal(store.value.updates.last_check_date, '2026-12-14');
    for (const time of [localTime(14, 23, 56), localTime(15, 0, 5), due - 1]) {
      clock.time = time;
      restart();
      await timers.startup.run();
      assert.equal(requests, 1);
    }
    clock.time = due;
    const recovered = restart();
    await timers.startup.run();
    assert.equal(requests, 2);
    assert.equal(recovered.store.value.updates.last_check_date, '2026-12-15');
    assert.equal(recovered.store.value.updates.failure_count, 0);
  });
}

test('a rejected check still reports its error and backs off on restart', async t => {
  const error = new Error('network unavailable');
  const errors = [];
  const {clock, timers, store, restart} = fixture(t, {
    check: async () => { throw error; },
    onError: cause => errors.push(cause),
  });
  await timers.startup.run();
  assert.equal(store.value.updates.next_check_at, clock.time + 900000);
  restart();
  await timers.startup.run();
  assert.deepEqual(errors, [error]);
});

test('an invalid clock cannot trigger a request loop; the next valid tick can check', async t => {
  const {clock, timers, calls, powerMonitor, store} = fixture(t);
  clock.time = NaN;
  await timers.startup.run();
  for (const time of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER]) {
    clock.time = time;
    await timers.periodic.run();
    powerMonitor.emit('resume');
    await tick();
  }
  assert.equal(calls.check, 0);
  assert.equal(store.value.updates.last_check_date, null);
  clock.time = localTime(14, 9);
  await timers.periodic.run();
  assert.equal(calls.check, 1);
});

test('checks can be disabled and timers reject invalid environment overrides', async t => {
  const {scheduler, powerMonitor, timers, calls, store} = fixture(t, {env: {REROLL_DESKTOP_DISABLE_UPDATE_CHECK: '1'}});
  assert.equal(powerMonitor.listenerCount('resume'), 0);
  assert.equal(timers.startup, undefined);
  assert.equal(timers.periodic, undefined);
  await scheduler.run(true);
  await scheduler.roleChanged();
  assert.equal(store.value.updates.last_check_date, null);
  assert.deepEqual(calls, {check: 0, prompt: 0});
  for (const value of ['0', '-1', 'NaN', 'Infinity', '0.5', '604800001']) {
    assert.equal(updateInterval({REROLL_DESKTOP_UPDATE_INTERVAL_MS: value}), DEFAULT_UPDATE_INTERVAL);
  }
});

test('stopping while a request is pending aborts it and prevents a late prompt or config write', async t => {
  const started = Promise.withResolvers();
  const {scheduler, store, calls, timers} = fixture(t, {check: signal => new Promise(resolve => {
    started.resolve();
    signal.addEventListener('abort', () => resolve(available));
  })});
  const pending = timers.startup.run();
  assert.equal(pending, scheduler.run(true));
  await started.promise;
  scheduler.stop();
  await pending;
  assert.equal(calls.prompt, 0);
  assert.equal(store.value.updates.next_check_at, null);
  assert.equal(store.value.updates.last_check_date, null);
});

test('switching to host invalidates a pending member result and bypasses the twelve-hour due time', async t => {
  const stale = Promise.withResolvers();
  let role = 'member';
  let memberSignal;
  const seen = [];
  const {scheduler, store, clock, calls, timers} = fixture(t, {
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
  await timers.startup.run();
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

test('shouldCheckOnStartup prioritizes known unapplied updates while honoring skip, snooze, quarantine and backoff', () => {
  const now = localTime(17, 10);
  const base = {
    last_check_date: '2026-12-17',
    next_check_at: now + DEFAULT_UPDATE_INTERVAL,
    failure_count: 0,
    remind_after: null,
    dismissed_version: null,
    verified_release: {version: '2026.12.17.7', sha256: 'a'.repeat(64)},
  };
  assert.equal(shouldCheckOnStartup(base, {now, currentVersion: '2026.12.17.7'}), false);
  assert.equal(shouldCheckOnStartup(base, {now, currentVersion: '2026.12.16.5'}), true);
  assert.equal(shouldCheckOnStartup({...base, dismissed_version: '2026.12.17.7'}, {now, currentVersion: '2026.12.16.5'}), false);
  assert.equal(shouldCheckOnStartup({...base, remind_after: now + 60000}, {now, currentVersion: '2026.12.16.5'}), false);
  assert.equal(shouldCheckOnStartup({...base, remind_after: now - 1}, {now, currentVersion: '2026.12.16.5'}), true);
  assert.equal(shouldCheckOnStartup({...base, failure_count: 1}, {now, currentVersion: '2026.12.16.5'}), false);
  assert.equal(shouldCheckOnStartup(base, {now, currentVersion: '2026.12.16.5', isFailedVersion: v => v === '2026.12.17.7'}), false);
});

test('runStartup separates network check resolution from user prompt dismissal and supports immediate startup gating', async t => {
  const network = Promise.withResolvers();
  const dialog = Promise.withResolvers();
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-startup-gate-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const clock = {time: localTime(17, 9)};
  t.mock.method(Date, 'now', () => clock.time);
  const powerMonitor = new EventEmitter();
  const timers = {
    setTimeout: (run, ms) => (timers.startup = {run, ms}),
    setInterval: (run, ms) => (timers.periodic = {run, ms}),
    clearTimeout: () => { timers.startup = null; },
    clearInterval: () => { timers.periodic = null; },
  };
  const store = new DesktopConfigStore(directory);
  let prompted = false;
  const scheduler = updateScheduler({
    store, timers, powerMonitor, now: () => clock.time, env: {},
    currentVersion: () => '2026.12.16.5',
    check: () => network.promise,
    prompt: () => { prompted = true; return dialog.promise; },
    onError: error => { throw error; },
  });
  t.after(() => scheduler.stop());
  scheduler.start({runStartup: false});
  assert.equal(timers.startup, undefined);
  assert.ok(timers.periodic);
  assert.equal(scheduler.shouldCheckStartup(), true);

  const startupCheck = scheduler.runStartup();
  let finishedResolved = false;
  startupCheck.finished.then(() => { finishedResolved = true; });
  network.resolve({...available, latestVersion: '2026.12.17.7', verified: {version: '2026.12.17.7', sha256: 'b'.repeat(64)}});
  const info = await startupCheck.checked;
  assert.equal(info.willPrompt, true);
  assert.equal(info.result.latestVersion, '2026.12.17.7');
  await tick();
  assert.equal(prompted, true);
  assert.equal(finishedResolved, false, 'finished waits for the user to respond to the update dialog');

  dialog.resolve('later');
  await startupCheck.finished;
  assert.equal(finishedResolved, true);
  assert.equal(scheduler.shouldCheckStartup(), false, 'snoozed update does not re-gate immediate reopen');
});
