import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {HostManager} from '../electron/host-manager.mjs';

test('a source host cannot silently switch ports or replace the desktop workspace', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'command-host-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const listener = net.createServer().listen(0, '0.0.0.0');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const port = listener.address().port;
  const config = {role: 'host', host: {team_id: randomUUID(), team_name: 'Test', preferred_port: port}};
  const stateDir = path.join(directory, 'host-state');
  mkdirSync(stateDir);
  const env = {...process.env, REROLL_DESKTOP_DATA_DIR: directory, REROLL_DESKTOP_PYTHON: process.execPath};
  const host = new HostManager({stateDir, env, fixedPort: true});
  t.after(() => host.stop());
  await assert.rejects(host.start(config), /No local host port/);
  assert.equal(existsSync(path.join(stateDir, 'host-runtime.log')), false);

  const entry = fileURLToPath(new URL('../command-host.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [entry, '--no-browser'], {env, encoding: 'utf8', timeout: 5000});
  writeFileSync(path.join(directory, 'desktop-config.json'), JSON.stringify(config));
  assert.equal(run().status, 1);
  assert.equal(existsSync(path.join(stateDir, 'installation-id')), false);
  writeFileSync(path.join(stateDir, 'installation-id'), 'a'.repeat(24));
  writeFileSync(path.join(stateDir, 'host-identity.json'), JSON.stringify(config.host));
  writeFileSync(path.join(stateDir, 'workspace-storage.json'), JSON.stringify({parent_dir: directory}));
  mkdirSync(path.join(directory, 'data'));
  const busy = run();
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, new RegExp(String(port)));
  assert.equal(existsSync(path.join(stateDir, 'host-runtime.log')), false);

  // The desktop app can be a client of this Mac's existing source host.
  const file = path.join(directory, 'desktop-config.json');
  const member = {...config, role: 'member', member: {bound_team_id: config.host.team_id}};
  writeFileSync(file, JSON.stringify(member));
  const check = () => spawnSync(process.execPath, [entry, 'check'], {env, encoding: 'utf8', timeout: 5000});
  assert.equal(check().status, 0);
  const occupied = run();
  assert.equal(occupied.status, 1);
  assert.match(occupied.stderr, new RegExp(String(port)));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), member);
  assert.equal(existsSync(path.join(stateDir, 'host-runtime.log')), false);

  for (const bound_team_id of [null, randomUUID()]) {
    writeFileSync(file, JSON.stringify({...member, member: {bound_team_id}}));
    assert.equal(check().status, 1);
  }
});
