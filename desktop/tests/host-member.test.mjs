import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {once} from 'node:events';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {verifyTrialHost} from '../electron/health.mjs';
import {HostManager, installationId, resolveBackend} from '../electron/host-manager.mjs';
import {MemberConnection, updateHostName} from '../electron/member-connection.mjs';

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

test('trial requires matching runtime identity, ready workspace and both static resources', async t => {
  let status;
  let broken;
  const server = http.createServer((request, reply) => {
    if (request.url === '/api/runtime/status') return reply.end(JSON.stringify(status));
    reply.writeHead(request.url === broken ? 302 : 200).end('asset');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => close(server));
  const port = server.address().port;
  const expected = {port, team_id: randomUUID(), installation_id: '4'.repeat(24), version: '2026.12.14.2', requireReady: true};
  const ready = {team_name: 'Test', team_id: expected.team_id, stage: 'ready', lan_port: port,
    installation_id: expected.installation_id, app_version: expected.version};
  for (const patch of [{stage: 'setup_required'}, {stage: 'recovery_required'}, {installation_id: '0'.repeat(24)},
    {team_id: randomUUID()}, {lan_port: port + 1}, {app_version: '2026.12.14.1'}]) {
    status = {...ready, ...patch};
    await assert.rejects(verifyTrialHost(expected));
  }
  status = ready;
  for (broken of ['/static/css/design-tokens.css', '/static/js/studio-shell.js']) {
    await assert.rejects(verifyTrialHost(expected));
  }
  broken = null;
  assert.equal((await verifyTrialHost(expected)).stage, 'ready');
  status = {...ready, stage: 'setup_required'};
  assert.equal((await verifyTrialHost({...expected, requireReady: false})).stage, 'setup_required');
});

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
  assert.equal(initial.status.installation_id, readFileSync(path.join(stateDir, 'installation-id'), 'utf8').trim());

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
  const checked = await verifyTrialHost({port: next.port, team_id: next.status.team_id,
    installation_id: next.status.installation_id, version: next.status.app_version});
  assert.equal(checked.stage, 'ready', 'a cookie-free probe checks public static assets without a login redirect');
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
  const forUpdate = await manager.start({role: 'host', host: {
    team_id: initial.status.team_id, team_name: 'Fixture Design Group', preferred_port: next.port,
  }});
  const states = [];
  await manager.shutdownForUpdate({progress: entry => states.push(entry.state)});
  assert.equal(states.at(-1), 'accepted');
  assert.throws(() => process.kill(forUpdate.pid, 0), {code: 'ESRCH'});
  assert.equal(manager.state.phase, 'stopped');
  assert.match(readFileSync(path.join(stateDir, 'host-runtime.log'), 'utf8'), /exited with code 0/);
  t.diagnostic(`Port ${preferred} occupied after probe, Python ${initial.pid} → ${next.pid} → ${manual.pid}, all reaped`);
});

test('a bound member waits after three failures and follows the verified team to a new port', async t => {
  const team = randomUUID();
  const otherTeam = randomUUID();
  let currentTeam = team;
  let version = '2026.12.13.3';
  function server() {
    return http.createServer((_, reply) => reply.end(JSON.stringify({
      team_id: currentTeam, team_name: 'Fixture', stage: 'ready', app_version: version,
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
  let preparations = 0;
  let aChecks = 0;
  a.on('request', () => aChecks++);
  let binding = {bound_team_id: team, bound_team_name: 'Fixture', last_known_url: endpoints[0]};
  const member = new MemberConnection({
    candidates: () => candidates, change: state => states.push(state),
    prepareUpdate: () => preparations++,
    save: next => { binding = next; },
    healthInterval: 90, retryInterval: 50, loopback: true,
  });
  t.after(() => member.stop());
  member.follow(binding);
  await waitFor(() => member.state.endpoint?.baseUrl === endpoints[0], 'initial member connection');
  const notice = {team_id: team, port: a.address().port, host_name: updateHostName('Studio'), app_version: version};
  candidates = [{...notice, ip: '192.168.1.33'}];
  await delay(150);
  assert.equal(preparations, 0, 'unrelated LAN hints cannot trigger a save');
  candidates = [{...notice, ip: '127.0.0.1'}];
  await waitFor(() => preparations === 1, 'verified update notice', 1200);
  await delay(140);
  assert.equal(preparations, 1);
  candidates = [];
  version = '2026.12.14.1';
  const previous = binding;
  await waitFor(() => states.at(-1)?.endpoint?.app_version === version, 'same-port version change', 1500);
  assert.equal(binding, previous, 'same team, address and login identity remain bound');
  assert.equal(states.filter(state => state.phase === 'connected').length, 2);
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

test('packaged hosts pin Python and keep the first canonical installation ID when the app moves', t => {
  const {directory, env} = sandbox(t);
  const runtime = path.join(directory, 'backend-runtime');
  const python = path.join(runtime, process.platform === 'win32' ? 'python/python.exe' : 'python/bin/python3');
  const module = path.join(runtime, 'backend/infinite_canvas/__main__.py');
  mkdirSync(path.dirname(python), {recursive: true});
  mkdirSync(path.dirname(module), {recursive: true});
  writeFileSync(module, '');
  writeFileSync(python, '');
  assert.deepEqual(resolveBackend(env, directory, true), {project: runtime, python});
  const overlay = path.join(directory, 'overlay');
  mkdirSync(path.join(overlay, 'backend/infinite_canvas'), {recursive: true});
  writeFileSync(path.join(overlay, 'backend/infinite_canvas/__main__.py'), '');
  const activated = resolveBackend(env, directory, true, overlay);
  assert.equal(activated.project, overlay);
  assert.equal(activated.python, python);
  const expected = createHash('sha256').update(realpathSync.native(runtime)).digest('hex').slice(0, 24);
  assert.equal(installationId(directory, runtime), expected);
  assert.equal(installationId(directory, path.join(directory, 'moved')), expected);
  writeFileSync(path.join(directory, 'installation-id'), 'bad-id');
  assert.throws(() => installationId(directory, runtime), /installation ID/);
  rmSync(python);
  assert.throws(() => resolveBackend(env, directory, true), /unavailable/);
  assert.throws(() => resolveBackend(env, directory, true, overlay), /unavailable/);
});

// A disposable loopback child gives the supervisor real process exit events,
// including deliberately invalid receipts the application would never emit.
const fixturePython = `
import json, os, time, uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
env = os.environ
control = Path(env["INFINITE_CANVAS_DESKTOP_CONTROL_DIR"])
state = Path(env["INFINITE_CANVAS_STATE_DIR"])
port = int(env["INFINITE_CANVAS_PORT"])
identity = (state / "installation-id").read_text().strip()
assert env["INFINITE_CANVAS_INSTALLATION_ID"] == identity
assert Path.cwd().resolve() == Path(env["INFINITE_CANVAS_PROJECT_DIR"]).resolve()
assert Path(env["PYTHONPATH"]).resolve() == (Path.cwd() / "backend").resolve()
version_file = Path.cwd() / "VERSION"
version = version_file.read_text().strip() if version_file.exists() else "2026.12.14.1"
if version == "crash":
    raise SystemExit(75)
class Status(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(dict(team_id=env["INFINITE_CANVAS_TEAM_ID"],
          team_name="test", stage="ready", app_version=version, lan_port=port,
          installation_id=identity)).encode())
with HTTPServer(("127.0.0.1", port), Status) as server:
    server.timeout = 0.01
    (control / "listening").touch()
    while not (control / "stop").exists():
        server.handle_request()
        file = control / "control-request.json"
        if not file.exists():
            continue
        data = json.loads(file.read_text())
        file.unlink()
        assert set(data) == {"request_id", "action", "timeout_ms", "cancel_active"}
        assert ((data["action"] == "shutdown_for_update" and data["cancel_active"] is False)
                or (data["action"] == "force_shutdown_for_update" and data["cancel_active"] is True))
        assert uuid.UUID(data["request_id"]).version == 4 and data["timeout_ms"] == 500
        mode = (state / "scenario").read_text()
        def publish(status, reasons):
            temp = control / "pending"
            temp.write_text(json.dumps(dict(
                request_id=str(uuid.uuid4()) if mode == "wrong-id" else data["request_id"],
                action="restart" if mode == "wrong-action" else data["action"],
                state=status, blocking_count=len(reasons), blocking_reasons=reasons,
                updated_at="2026-12-14T08:45:00Z")))
            temp.replace(control / "control-receipt.json")
        if mode == "silence":
            continue
        if mode == "workspace-busy":
            publish("rejected", ["workspace_move"])
            continue
        if mode in ("rejected", "timeout"):
            publish("waiting", ["generation_runs", "matting_jobs"])
            time.sleep(0.26)
            publish(mode, ["generation_runs"])
            continue
        if mode == "force-accepted":
            assert data["action"] == "force_shutdown_for_update" and data["cancel_active"] is True
            publish("accepted", [])
            raise SystemExit(0)
        if mode != "exit-only":
            publish("accepted", [])
        if mode == "hang":
            continue
        raise SystemExit(75 if mode == "restart" else 0)
`;

async function managedFixture(t) {
  const {directory, env} = sandbox(t);
  const source = path.join(directory, 'fixture');
  const module = path.join(source, 'backend/infinite_canvas/__main__.py');
  mkdirSync(path.dirname(module), {recursive: true});
  writeFileSync(module, fixturePython);
  const stateDir = path.join(directory, 'host-state');
  const manager = new HostManager({
    stateDir, packaged: false,
    env: {...env, REROLL_DESKTOP_PROJECT_DIR: source, INFINITE_CANVAS_INSTALLATION_ID: 'ignore-this'},
  });
  const config = {role: 'host', host: {team_id: randomUUID(), team_name: 'test', preferred_port: 39010}};
  const host = await manager.start(config);
  const stop = async () => {
    await manager.stop();
    rmSync(directory, {recursive: true, force: true});
  };
  return {manager, config, host, stop, source, directory, scenario: mode => writeFileSync(path.join(stateDir, 'scenario'), mode)};
}

async function trialFixture(t, candidate = '2026.12.14.2', fallback = true) {
  const fixture = await managedFixture(t);
  const {manager, host, source, directory, config} = fixture;
  const projectDir = path.join(directory, 'candidate');
  mkdirSync(path.join(projectDir, 'backend/infinite_canvas'), {recursive: true});
  writeFileSync(path.join(projectDir, 'backend/infinite_canvas/__main__.py'), fixturePython);
  writeFileSync(path.join(projectDir, 'VERSION'), candidate);
  const events = [];
  const version = '2026.12.14.2';
  const active = {version: host.status.app_version, projectDir: source, release_sequence: 2026121401};
  const overlayStore = {
    getActiveRuntime: () => active,
    beginTrial(target, sequence) {
      assert.throws(() => process.kill(host.pid, 0), {code: 'ESRCH'});
      assert.equal(sequence, 2026121402);
      events.push(['trial', target]);
      return projectDir;
    },
    commitTrial(target) {
      events.push(['committed', target, manager.state.phase]);
      Object.assign(active, {version: target, projectDir, release_sequence: 2026121402});
    },
    abortTrial(target) {
      events.push(['quarantined', target]);
      if (!fallback) writeFileSync(path.join(source, 'VERSION'), 'crash');
      return active;
    },
  };
  fixture.scenario('accepted');
  const apply = () => manager.applyOverlay({config, overlayStore, version, release_sequence: 2026121402, timeoutMs: 500});
  return {...fixture, apply, events, version};
}

test('an accepted shutdown starts a private same-port trial and publishes only the committed version', async t => {
  const {manager, config, host, events, apply, version, stop} = await trialFixture(t);
  try {
    const update = apply();
    for (const action of [() => manager.restart(), () => manager.start(config), () => manager.stop(),
      () => manager.shutdownForUpdate(), apply]) await assert.rejects(action(), {code: 'HOST_BUSY'});
    const result = await update;
    assert.equal(result.status, 'updated');
    assert.deepEqual(events, [['trial', version], ['committed', version, 'trial']]);
    assert.equal(manager.state.host.port, host.port);
    assert.equal(manager.state.host.status.installation_id, host.status.installation_id);
    assert.equal(manager.state.host.status.app_version, version);
    await manager.stop();
    assert.equal((await manager.start(config)).status.app_version, version);
  } finally {
    await stop();
  }
});

test('a wrong version or failed start is quarantined, and a broken fallback requires repair', async t => {
  for (const [candidate, fallback] of [['2026.12.14.3', true], ['crash', true], ['crash', false]]) {
    const {manager, events, host, apply, version, stop} = await trialFixture(t, candidate, fallback);
    try {
      const result = await apply();
      assert.equal(result.status, fallback ? 'rolled-back' : 'repair-required');
      assert.deepEqual(events, [['trial', version], ['quarantined', version]]);
      assert.equal(manager.state.phase, fallback ? 'running' : 'failed');
      if (fallback) {
        assert.equal(manager.state.host.status.app_version, host.status.app_version);
        assert.equal(manager.state.host.status.installation_id, host.status.installation_id);
        assert.equal(manager.state.host.port, host.port);
      }
    } finally {
      await stop();
    }
  }
});

test('an update timeout preserves the old PID and never marks the candidate pending', async t => {
  const {manager, host, events, apply, scenario, stop} = await trialFixture(t);
  try {
    scenario('timeout');
    await assert.rejects(apply(), {code: 'HOST_TIMEOUT'});
    assert.deepEqual(events, []);
    assert.equal(manager.state.host.pid, host.pid);
  } finally {
    await stop();
  }
});

test('maintenance blocks start, stop and restart, reports active tasks and never forces a timeout', async t => {
  const {manager, host, config, scenario, stop} = await managedFixture(t);
  try {
    for (const mode of ['timeout', 'rejected', 'hang', 'silence']) {
      scenario(mode);
      const reports = [];
      const update = manager.shutdownForUpdate({timeoutMs: 500, progress: entry => reports.push(entry)});
      await assert.rejects(manager.restart(), {code: 'HOST_BUSY'});
      await assert.rejects(manager.start(config), {code: 'HOST_BUSY'});
      await assert.rejects(manager.stop(), {code: 'HOST_BUSY'});
      await assert.rejects(manager.shutdownForUpdate(), {code: 'HOST_BUSY'});
      await assert.rejects(update, {code: mode === 'rejected' ? 'HOST_REJECTED' : 'HOST_TIMEOUT'});
      if (['timeout', 'rejected'].includes(mode)) {
        assert.equal(reports[0].state, 'waiting');
        assert.equal(reports[0].blocking_count, 2);
        assert.deepEqual(reports[0].blocking_reasons, ['generation_runs', 'matting_jobs']);
        assert.equal(reports.at(-1).state, mode);
      }
      assert.equal(manager.state.phase, 'running');
      assert.equal(manager.state.host.pid, host.pid);
      process.kill(host.pid, 0);
    }
    scenario('accepted');
    await manager.shutdownForUpdate({timeoutMs: 500});
    assert.equal(manager.state.phase, 'stopped');
  } finally {
    await stop();
  }
});

test('wrong request, wrong action, missing receipt and exit 75 all prevent installation and relaunch', async t => {
  for (const mode of ['wrong-id', 'wrong-action', 'exit-only', 'restart']) {
    const {manager, scenario, stop} = await managedFixture(t);
    try {
      scenario(mode);
      await assert.rejects(manager.shutdownForUpdate({timeoutMs: 500}), {code: 'HOST_EXIT'});
      await delay(50);
      assert.equal(manager.state.phase, 'stopped');
      assert.equal(manager.state.host, null);
      assert.equal(readFileSync(manager.log, 'utf8').match(/Started Python PID/g).length, 1);
    } finally {
      await stop();
    }
  }
});

test('force update cancels via control channel, falls back on wedged hosts, and refuses workspace moves', async t => {
  const {manager, host, scenario, stop} = await managedFixture(t);
  try {
    scenario('workspace-busy');
    await assert.rejects(manager.shutdownForUpdate({timeoutMs: 500, force: true}), {code: 'HOST_WORKSPACE_BUSY'});
    assert.equal(manager.state.phase, 'running');
    assert.equal(manager.state.host.pid, host.pid);
    process.kill(host.pid, 0);

    scenario('force-accepted');
    const reports = [];
    await manager.shutdownForUpdate({timeoutMs: 500, force: true, progress: entry => reports.push(entry.state)});
    assert.equal(reports.at(-1), 'accepted');
    assert.equal(manager.state.phase, 'stopped');
    assert.throws(() => process.kill(host.pid, 0), {code: 'ESRCH'});
  } finally {
    await stop();
  }

  const wedged = await managedFixture(t);
  try {
    wedged.scenario('silence');
    await wedged.manager.shutdownForUpdate({timeoutMs: 500, force: true});
    assert.equal(wedged.manager.state.phase, 'stopped');
    assert.throws(() => process.kill(wedged.host.pid, 0), {code: 'ESRCH'});
  } finally {
    await wedged.stop();
  }
});

test('applyOverlay boots directly into the new version from stopped state without launching the old host', async t => {
  const {directory, env} = sandbox(t);
  const source = path.join(directory, 'fixture-base');
  const candidate = path.join(directory, 'fixture-next');
  for (const [dir, ver] of [[source, '2026.12.14.1'], [candidate, '2026.12.14.2']]) {
    mkdirSync(path.join(dir, 'backend/infinite_canvas'), {recursive: true});
    writeFileSync(path.join(dir, 'backend/infinite_canvas/__main__.py'), fixturePython);
    writeFileSync(path.join(dir, 'VERSION'), ver);
  }
  const stateDir = path.join(directory, 'host-state');
  mkdirSync(stateDir, {recursive: true});
  writeFileSync(path.join(stateDir, 'workspace-storage.json'), '{}');
  const manager = new HostManager({
    stateDir, packaged: false,
    env: {...env, REROLL_DESKTOP_PROJECT_DIR: source},
  });
  const config = {role: 'host', host: {team_id: randomUUID(), team_name: 'test', preferred_port: 39110}};
  const active = {version: '2026.12.14.1', projectDir: source, release_sequence: 2026121401};
  const events = [];
  const overlayStore = {
    getActiveRuntime: () => active,
    beginTrial(target, seq) {
      events.push(['trial', target, seq]);
      return candidate;
    },
    commitTrial(target) {
      events.push(['committed', target]);
      Object.assign(active, {version: target, projectDir: candidate, release_sequence: 2026121402});
    },
    abortTrial(target) {
      events.push(['quarantined', target]);
      return active;
    },
  };
  try {
    assert.equal(manager.state.phase, 'stopped');
    const result = await manager.applyOverlay({
      config, overlayStore, version: '2026.12.14.2', release_sequence: 2026121402, timeoutMs: 500,
    });
    assert.equal(result.status, 'updated');
    assert.deepEqual(events, [['trial', '2026.12.14.2', 2026121402], ['committed', '2026.12.14.2']]);
    assert.equal(manager.state.phase, 'running');
    assert.equal(manager.state.host.status.app_version, '2026.12.14.2');
    assert.equal(readFileSync(manager.log, 'utf8').match(/Started Python PID/g).length, 1);
  } finally {
    await manager.stop();
  }
});

test('force applyOverlay replaces a wedged running host with the new overlay version', async t => {
  const {manager, host, config, scenario, stop, directory, source} = await trialFixture(t);
  try {
    scenario('silence');
    const active = {version: host.status.app_version, projectDir: source, release_sequence: 2026121401};
    const candidateDir = path.join(directory, 'candidate');
    const events = [];
    const overlayStore = {
      getActiveRuntime: () => active,
      beginTrial(target) {
        assert.throws(() => process.kill(host.pid, 0), {code: 'ESRCH'});
        events.push(['trial', target]);
        return candidateDir;
      },
      commitTrial(target) {
        events.push(['committed', target]);
        Object.assign(active, {version: target, projectDir: candidateDir, release_sequence: 2026121402});
      },
      abortTrial() { return active; },
    };
    const outcome = await manager.applyOverlay({
      config, overlayStore, version: '2026.12.14.2', release_sequence: 2026121402, timeoutMs: 500, force: true,
    });
    assert.equal(outcome.status, 'updated');
    assert.deepEqual(events, [['trial', '2026.12.14.2'], ['committed', '2026.12.14.2']]);
    assert.equal(manager.state.host.status.app_version, '2026.12.14.2');
    assert.equal(manager.state.host.port, host.port);
  } finally {
    await stop();
  }
});
