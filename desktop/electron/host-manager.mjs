import {spawn} from 'node:child_process';
import {appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isLabel, isPort, isTeamId} from './config.mjs';
import {canOpenCanvas, requestJson, verifyHost} from './health.mjs';
import {findAvailablePort} from './network.mjs';

const SOURCE = fileURLToPath(new URL('../../', import.meta.url));
const RESTART = 75;
const PORT_COUNT = 100;
const BOOT_TIMEOUT = 30000;
const INITIAL = {phase: 'stopped', host: null, error: null};

export function resolveBackend(env = process.env, resources = process.resourcesPath) {
  const bundle = resources && path.join(resources, 'backend-runtime');
  const bundled = !env.REROLL_DESKTOP_PROJECT_DIR && bundle && existsSync(bundle);
  const project = path.resolve(env.REROLL_DESKTOP_PROJECT_DIR || (bundled ? bundle : SOURCE));
  const relative = bundled
    ? (process.platform === 'win32' ? 'python/python.exe' : 'python/bin/python3')
    : (process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  const python = path.resolve(env.REROLL_DESKTOP_PYTHON || path.join(project, relative));
  if (!existsSync(python) || !existsSync(path.join(project, 'backend', 'infinite_canvas', '__main__.py'))) {
    throw new Error('The Reroll Python runtime is unavailable');
  }
  return {project, python};
}

function childEnvironment(base, stateDir, runtime, settings, control, port) {
  const env = {...base};
  for (const key of Object.keys(env)) {
    if (/^PYTHON|^VIRTUAL_ENV$|^__PYVENV_LAUNCHER__$|^INFINITE_CANVAS_SUPERVISOR_FD$/i.test(key)) delete env[key];
  }
  const cache = path.join(stateDir, 'cache');
  return {
    ...env,
    INFINITE_CANVAS_HOST: '0.0.0.0',
    INFINITE_CANVAS_PORT: String(port),
    INFINITE_CANVAS_STATE_DIR: stateDir,
    INFINITE_CANVAS_INSTANCE_STATE_DIR: path.join(stateDir, 'instance-state'),
    INFINITE_CANVAS_CACHE_DIR: cache,
    NUMBA_CACHE_DIR: path.join(cache, 'numba'),
    INFINITE_CANVAS_TEAM_ID: settings.team_id,
    INFINITE_CANVAS_TEAM_NAME: settings.team_name,
    INFINITE_CANVAS_SUPERVISOR_PID: String(process.pid),
    INFINITE_CANVAS_PROJECT_DIR: runtime.project,
    INFINITE_CANVAS_DESKTOP_CONTROL_DIR: control,
    PYTHONPATH: path.join(runtime.project, 'backend'),
    PYTHONUTF8: '1',
    PYTHONUNBUFFERED: '1',
  };
}

async function waitForExit(record, ms) {
  const timeout = new AbortController();
  try {
    return await Promise.race([record.closed, delay(ms, null, {signal: timeout.signal, ref: false})]);
  } finally {
    timeout.abort();
  }
}

export class HostManager {
  #state = INITIAL;
  #target = null;
  #record = null;
  #work = Promise.resolve();
  #operation = null;
  #restartTimes = [];

  constructor({stateDir, env = process.env, resources = process.resourcesPath, change = () => {}}) {
    Object.assign(this, {stateDir, env, resources, change});
    this.log = path.join(stateDir, 'host-runtime.log');
  }

  get state() {
    return this.#state;
  }

  async start(config) {
    if (config.role !== 'host') throw new Error('Only the host edition can start Python');
    const {team_id, team_name, preferred_port} = config.host;
    if (!isTeamId(team_id) || !isLabel(team_name) || !team_name.trim() || !isPort(preferred_port)) {
      throw new Error('Enter a valid team name and host port');
    }
    const settings = {team_id, team_name, preferred_port};
    if (this.#target && JSON.stringify(this.#target.settings) === JSON.stringify(settings)) {
      if (this.#operation) return this.#operation;
      if (this.#state.host && this.#state.phase === 'running') return this.#state.host;
    }
    return this.#replace(settings);
  }

  async restart() {
    if (!this.#target || this.#state.phase !== 'running') throw new Error('The Reroll host is not running');
    const record = this.#record;
    const {host} = this.#state;
    const rejected = path.join(record.control, 'restart-rejected');
    rmSync(rejected, {force: true});
    writeFileSync(path.join(record.control, 'restart'), '', {mode: 0o600});
    this.#set({phase: 'restarting', host, error: null});
    while (this.#record === record && !await waitForExit(record, 250)) {
      if (existsSync(rejected)) {
        this.#set({phase: 'running', host, error: 'Could not restart the Reroll host'});
        return;
      }
    }
  }

  stop() {
    this.#target?.controller.abort();
    this.#target = null;
    if (this.#state.phase !== 'stopped') this.#set({phase: 'stopping', host: null, error: null});
    return this.#enqueue(async () => {
      await this.#stopRecord();
      this.#set(INITIAL);
    });
  }

  async inspectWorkspace(host, workspaceDir) {
    if (!workspaceDir || this.#state.host !== host || host.status.stage !== 'setup_required') return null;
    const origin = new URL(host.status.baseUrl);
    if (origin.hostname !== '127.0.0.1') return null;
    const setup = await requestJson(new URL('/api/setup/status', origin));
    if (setup?.required !== true || setup.workspace_configured !== false || this.#state.host !== host) return null;
    const result = await requestJson(new URL('/api/setup/inspect-workspace', origin), {
      method: 'POST', body: {workspace_directory: workspaceDir}, timeout: 12000, maxBytes: 64 * 1024,
    });
    if (!result || typeof result.workspace_directory !== 'string' || !path.isAbsolute(result.workspace_directory)
        || this.#state.host !== host) return null;
    const {workspace_directory, status, next_step, message_code, account_source, account_count, has_model_config} = result;
    return {
      workspace_directory, status, next_step, message_code,
      ...(account_source === 'existing_installation' && Number.isSafeInteger(account_count) && account_count > 0
        ? {account_source, account_count, has_model_config: has_model_config === true} : {}),
    };
  }

  #replace(settings) {
    this.#target?.controller.abort();
    const target = {settings, controller: new AbortController()};
    this.#target = target;
    this.#restartTimes = [];
    const operation = this.#enqueue(async () => {
      if (this.#target !== target) return null;
      this.#set({phase: 'starting', host: null, error: null});
      await this.#stopRecord();
      return this.#boot(target);
    });
    this.#operation = operation;
    operation.finally(() => {
      if (this.#operation === operation) this.#operation = null;
    }).catch(() => {});
    return operation;
  }

  #enqueue(work) {
    const next = this.#work.then(work);
    this.#work = next.catch(() => {});
    return next;
  }

  #set(state) {
    this.#state = state;
    this.change(state);
  }

  #log(message) {
    try {
      appendFileSync(this.log, `[${new Date().toISOString()}] ${message}\n`, {mode: 0o600});
    } catch (error) {
      console.error('Could not write the host log', error.code);
    }
  }

  async #boot(target) {
    const {settings, controller: {signal}} = target;
    try {
      signal.throwIfAborted();
      const runtime = resolveBackend(this.env, this.resources);
      mkdirSync(this.stateDir, {recursive: true, mode: 0o700});
      const last = Math.min(settings.preferred_port + PORT_COUNT, 65536);
      for (let next = settings.preferred_port; next < last;) {
        signal.throwIfAborted();
        const port = await findAvailablePort(next, last - next);
        next = port + 1;
        signal.throwIfAborted();
        const record = this.#spawn(runtime, settings, port);
        this.#record = record;
        const result = await this.#awaitHealth(record, settings, signal);
        if (result === 'port-in-use') {
          this.#log(`Port ${port} was claimed after the probe, trying the next port`);
          await this.#stopRecord();
          continue;
        }
        if (this.#record !== record || record.result) throw new Error('The Python host stopped during startup');
        const host = {pid: record.child.pid, port, status: result};
        this.#set({phase: 'running', host, error: null});
        record.closed.then(exit => this.#enqueue(() => this.#onExit(record, target, exit))).catch(() => {});
        return host;
      }
      throw new Error('No local host port is available');
    } catch (error) {
      await this.#stopRecord();
      if (signal.aborted) return null;
      this.#set({phase: 'failed', host: null, error: error.message});
      throw error;
    }
  }

  #spawn(runtime, settings, port) {
    const control = mkdtempSync(path.join(this.stateDir, '.process-'));
    try {
      const fd = openSync(this.log, 'a', 0o600);
      let child;
      try {
        child = spawn(runtime.python, ['-s', '-B', '-P', '-m', 'infinite_canvas'], {
          cwd: runtime.project,
          env: childEnvironment(this.env, this.stateDir, runtime, settings, control, port),
          stdio: ['ignore', fd, fd],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } finally {
        closeSync(fd);
      }
      const record = {child, control, port, result: null};
      record.closed = new Promise(resolve => {
        child.once('error', () => resolve(record.result = {code: null, signal: null, spawnError: true}));
        child.once('exit', (code, signal) => resolve(record.result = {code, signal}));
      });
      this.#log(`Started Python PID ${child.pid ?? 'unavailable'} on port ${port}`);
      return record;
    } catch (error) {
      rmSync(control, {recursive: true, force: true});
      throw error;
    }
  }

  async #awaitHealth(record, settings, signal) {
    const origin = `http://127.0.0.1:${record.port}/`;
    const deadline = performance.now() + BOOT_TIMEOUT;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if (record.result) {
        if (existsSync(path.join(record.control, 'port-in-use'))) return 'port-in-use';
        throw new Error(record.result.spawnError ? 'Could not start the Python runtime' : 'The Python host exited during startup');
      }
      if (existsSync(path.join(record.control, 'listening'))) {
        const status = await verifyHost(origin, settings.team_id, {signal}).catch(() => null);
        signal.throwIfAborted();
        if (canOpenCanvas(status)) return status;
      }
      await delay(100, undefined, {signal});
    }
    throw new Error('The Reroll host did not become ready');
  }

  async #stopRecord() {
    const record = this.#record;
    if (!record) return;
    if (!record.result) {
      try { writeFileSync(path.join(record.control, 'stop'), '', {mode: 0o600}); } catch {}
      if (!await waitForExit(record, 5000)) {
        await this.#signal(record, 'SIGTERM');
        if (!await waitForExit(record, 2000)) {
          await this.#signal(record, 'SIGKILL');
          if (!await waitForExit(record, 2000)) throw new Error('Could not stop the Python host');
        }
      }
    }
    this.#reap(record);
  }

  async #signal(record, signal) {
    if (record.result || !record.child.pid) return;
    try {
      if (process.platform === 'win32') {
        const taskkill = path.join(this.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const killer = spawn(taskkill, ['/pid', String(record.child.pid), '/t', '/f'], {stdio: 'ignore', windowsHide: true});
        await new Promise(resolve => {
          killer.once('error', () => { record.child.kill(); resolve(); });
          killer.once('exit', code => { if (code) record.child.kill(); resolve(); });
        });
      } else {
        process.kill(-record.child.pid, signal);
      }
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }

  #reap(record) {
    this.#record = null;
    const {code, signal} = record.result;
    this.#log(`Python PID ${record.child.pid ?? 'unavailable'} exited with ${code === null ? signal || 'a spawn error' : 'code ' + code}`);
    rmSync(record.control, {recursive: true, force: true});
  }

  async #onExit(record, target, {code}) {
    if (this.#record !== record) return;
    this.#reap(record);
    if (target !== this.#target) return;
    if (code !== RESTART) {
      this.#set({phase: 'failed', host: null, error: 'The Python host stopped unexpectedly'});
      return;
    }
    const now = performance.now();
    this.#restartTimes = this.#restartTimes.filter(time => now - time < 60000);
    if (this.#restartTimes.length >= 4) {
      this.#set({phase: 'failed', host: null, error: 'The Python host restarted repeatedly'});
      return;
    }
    this.#restartTimes.push(now);
    this.#set({phase: 'starting', host: null, error: null});
    await this.#boot(target);
  }
}
