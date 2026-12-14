import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DesktopConfigStore, desktopDataDirectory} from '../electron/config.mjs';

test('uses platform data paths and prioritizes the portable override', () => {
  const home = path.join(tmpdir(), 'test-home');
  const env = {LOCALAPPDATA: path.join(home, 'Local')};
  assert.equal(desktopDataDirectory({}, 'darwin', home), path.join(home, 'Library', 'Application Support', 'com.reroll.canvas'));
  assert.equal(desktopDataDirectory(env, 'win32', home), path.join(env.LOCALAPPDATA, 'com.reroll.canvas'));
  assert.equal(desktopDataDirectory({...env, REROLL_DESKTOP_DATA_DIR: home}, 'win32', '/unused'), home);
});

test('persists complete settings, recovers corrupt JSON and honors the M1 identity', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-config-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const teamId = randomUUID();
  const file = path.join(directory, 'desktop-config.json');
  mkdirSync(path.join(directory, 'host-state'));
  writeFileSync(path.join(directory, 'host-state', 'host-identity.json'), JSON.stringify({
    version: 1, team_id: teamId, team_name: 'Fixture Studio',
  }));
  const store = new DesktopConfigStore(directory);
  assert.equal(store.value.host.team_id, teamId);
  assert.equal(store.value.host.team_name, 'Fixture Studio');
  const member = {bound_team_id: randomUUID(), bound_team_name: 'Design', last_known_url: 'http://192.168.1.15:18420/'};
  store.update({role: 'member', language: 'en', member, updates: {dismissed_version: '2026.12.14.1'}});
  assert.deepEqual(new DesktopConfigStore(directory).value, store.value);
  assert.deepEqual(JSON.parse(readFileSync(file)).member, member);
  assert.deepEqual(JSON.parse(readFileSync(file)).updates, {
    dismissed_version: '2026.12.14.1', next_check_at: null, remind_after: null, failure_count: 0, verified_release: null,
  });

  writeFileSync(file, '{bad json');
  assert.equal(new DesktopConfigStore(directory).value.host.team_id, teamId);
  assert.equal(JSON.parse(readFileSync(file)).role, 'unset');
  assert.equal(JSON.parse(readFileSync(file)).updates.dismissed_version, null);
});

test('update settings survive partial changes and reject invalid versions, dates, counts and pins', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-config-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const store = new DesktopConfigStore(directory);
  const empty = store.value.updates;
  const timestamp = Date.now() + 7000;
  const pin = {version: '2026.12.14.1', sha256: 'a'.repeat(64)};
  store.update({updates: {next_check_at: timestamp, failure_count: 3, verified_release: pin}});
  store.update({updates: {remind_after: timestamp, dismissed_version: pin.version}});
  assert.deepEqual(new DesktopConfigStore(directory).value.updates, {
    next_check_at: timestamp, remind_after: timestamp, dismissed_version: pin.version, failure_count: 3, verified_release: pin,
  });
  for (const invalid of [true, '1', 1.5, -1, Infinity, Number.MAX_SAFE_INTEGER, {}, [], null]) {
    const {updates} = store.update({updates: {
      next_check_at: invalid, remind_after: invalid, dismissed_version: '2026.02.29.1',
      failure_count: invalid, verified_release: {...pin, sha256: invalid}, unknown: 1,
    }});
    assert.deepEqual(updates, empty);
  }
});
