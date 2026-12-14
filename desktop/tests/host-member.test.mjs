import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {once} from 'node:events';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {HostManager} from '../electron/host-manager.mjs';
import {MemberConnection} from '../electron/member-connection.mjs';

const project = fileURLToPath(new URL('../../', import.meta.url));
const password = 'synthetic-desktop-test-only';

async function waitFor(predicate, label, timeout = 18000) {
  const deadline = Date.now() + timeout;
  do {
    const value = predicate();
    if (value) return value;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

async function reserve(port = 0, host = '0.0.0.0') {
  const server = net.createServer().listen({port, host});
  await once(server, 'listening');
  return server;
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-host-test-'));
  for (const subdirectory of ['home', 'cache', 'sessions', 'legacy', 'workspace']) {
    mkdirSync(path.join(directory, subdirectory));
  }
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const home = path.join(directory, 'home');
  return {
    directory,
    env: {
      ...process.env,
      HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      XDG_STATE_HOME: home, XDG_CACHE_HOME: path.join(directory, 'cache'),
      REROLL_DESKTOP_DATA_DIR: directory,
      INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT: path.join(directory, 'legacy'),
      INFINITE_CANVAS_FAST_TEST_KDF: '1',
      AUTH_COOKIE_SECURE: '0',
      REROLL_DESKTOP_PROJECT_DIR: project,
      REROLL_DESKTOP_PYTHON: process.env.REROLL_DESKTOP_TEST_PYTHON,
    },
  };
}

test('a member never resolves a backend runtime', async t => {
  const {directory} = sandbox(t);
  const manager = new HostManager({stateDir: path.join(directory, 'must-not-exist'), env: {REROLL_DESKTOP_PYTHON: '/invalid'}});
  await assert.rejects(manager.start({role: 'member'}), /host edition/i);
  assert.equal(existsSync(path.join(directory, 'must-not-exist')), false);
  assert.equal(manager.state.phase, 'stopped');
});

test('real Python wins a port race, exits with 75 on setup restart, and is reaped', {skip: process.platform === 'win32', timeout: 50000}, async t => {
  const {directory, env} = sandbox(t);
  assert.ok(path.isAbsolute(env.REROLL_DESKTOP_PYTHON || '') && existsSync(env.REROLL_DESKTOP_PYTHON),
    'Set REROLL_DESKTOP_TEST_PYTHON to an absolute path to a Python interpreter with the locked dependencies');
  const temporary = await reserve();
  const preferred = temporary.address().port;
  await close(temporary);
  const wrapper = path.join(directory, 'wait-for-race.sh');
  const reached = path.join(directory, 'reached');
  const resume = path.join(directory, 'resume');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(wrapper, `#!/bin/sh
if [ "$INFINITE_CANVAS_PORT" = "${preferred}" ]; then
  touch ${quote(reached)}
  while [ ! -f ${quote(resume)} ]; do sleep 0.02; done
fi
exec ${quote(env.REROLL_DESKTOP_PYTHON)} "$@"
`);
  chmodSync(wrapper, 0o700);
  const stateDir = path.join(directory, 'host-state');
  const manager = new HostManager({stateDir, env: {...env, REROLL_DESKTOP_PYTHON: wrapper}});
  t.after(() => manager.stop());
  const starts = manager.start({role: 'host', host: {
    team_id: randomUUID(), team_name: 'Fixture Design Group', preferred_port: preferred,
  }});
  starts.catch(() => {});
  await waitFor(() => existsSync(reached), 'the real child before bind');
  const racer = await reserve(preferred);
  t.after(() => close(racer));
  writeFileSync(resume, '');
  const initial = await starts;
  assert.equal(initial.port, preferred + 1);
  assert.equal(initial.status.stage, 'setup_required');

  const setup = await fetch(new URL('/api/setup', initial.status.baseUrl), {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({workspace_directory: path.join(directory, 'workspace'), username: 'fixture-owner', password}),
  });
  assert.equal(setup.status, 200, await setup.text());
  const restarted = await fetch(new URL('/api/runtime/restart', initial.status.baseUrl), {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Cookie: setup.headers.get('set-cookie').split(';')[0]},
    body: JSON.stringify({cancel_active: false}),
  });
  assert.equal(restarted.status, 200, await restarted.text());
  const next = await waitFor(() => {
    const host = manager.state.host;
    return host?.pid !== initial.pid && host?.status.stage === 'ready' && host;
  }, 'ready replacement process');
  assert.throws(() => process.kill(initial.pid, 0), {code: 'ESRCH'});
  assert.match(readFileSync(path.join(stateDir, 'host-runtime.log'), 'utf8'), /exited with code 75/);
  await manager.restart();
  const manual = await waitFor(() => {
    const host = manager.state.host;
    return host?.pid !== next.pid && host?.status.stage === 'ready' && host;
  }, 'ready process after a desktop restart');
  assert.throws(() => process.kill(next.pid, 0), {code: 'ESRCH'});
  await manager.stop();
  assert.throws(() => process.kill(manual.pid, 0), {code: 'ESRCH'});
  assert.equal(manager.state.phase, 'stopped');
  const available = await reserve(next.port);
  await close(available);
  assert.equal([...readFileSync(path.join(stateDir, 'host-runtime.log'), 'utf8').matchAll(/exited with code 75/g)].length, 2);
  t.diagnostic(`Port ${preferred} occupied after probe, Python ${initial.pid} → ${next.pid} → ${manual.pid}, all reaped`);
});

test('a bound member waits after three failures and follows the verified team to a new port', async t => {
  const team = randomUUID();
  const otherTeam = randomUUID();
  let currentTeam = team;
  function server() {
    return http.createServer((_, reply) => reply.end(JSON.stringify({
      team_id: currentTeam, team_name: 'Fixture', stage: 'ready', app_version: '2026.12.13.3',
      lan_port: reply.socket.localPort, installation_id: '0123456789abcdef01234567',
    })));
  }
  const a = server().listen(0, '127.0.0.1');
  const b = server().listen(0, '127.0.0.1');
  t.after(() => { a.close(); b.close(); });
  await Promise.all([once(a, 'listening'), once(b, 'listening')]);
  const endpoints = [a, b].map(s => `http://127.0.0.1:${s.address().port}/`);
  const states = [];
  let candidates = [];
  let aChecks = 0;
  a.on('request', () => aChecks++);
  let binding = {bound_team_id: team, bound_team_name: 'Fixture', last_known_url: endpoints[0]};
  const member = new MemberConnection({
    candidates: () => candidates, change: state => states.push(state),
    save: next => { binding = next; },
    healthInterval: 90, retryInterval: 50, loopback: true,
  });
  t.after(() => member.stop());
  member.follow(binding);
  await waitFor(() => member.state.endpoint?.baseUrl === endpoints[0], 'initial member connection');
  currentTeam = otherTeam;
  const before = aChecks;
  await waitFor(() => states.some(state => state.phase === 'waiting'), 'three unsuccessful probes');
  assert.ok(aChecks >= before + 3);
  candidates = [{team_id: team, ip: '127.0.0.1', port: b.address().port}];
  await delay(160);
  assert.equal(member.state.phase, 'waiting', 'the advertised endpoint currently belongs to the wrong team');
  currentTeam = team;
  await close(a);
  await waitFor(() => member.state.endpoint?.baseUrl === endpoints[1], 'new member connection');
  assert.equal(binding.last_known_url, endpoints[1]);
});
