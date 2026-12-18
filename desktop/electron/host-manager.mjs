import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isLabel, isPort, isTeamId, releaseSequence, writeAtomic} from './config.mjs';
import {canOpenCanvas, requestJson, verifyHost, verifyTrialHost} from './health.mjs';
import {findAvailablePort} from './network.mjs';

const SOURCE = fileURLToPath(new URL('../../', import.meta.url));
const RESTART = 75;
const PORT_COUNT = 100;
const BOOT_TIMEOUT = 30000;
const INITIAL = {phase: 'stopped', host: null, error: null};

export function resolveBackend(env = process.env, resources = process.resourcesPath, packaged, projectDir) {
  const bundle = resources && path.join(resources, 'backend-runtime');
  const bundled = packaged ?? (bundle && existsSync(bundle));
  const base = path.resolve(bundled ? bundle : env.REROLL_DESKTOP_PROJECT_DIR || SOURCE);
  const project = projectDir ? path.resolve(projectDir) : base;
  const relative = bundled
    ? (process.platform === 'win32' ? 'python/python.exe' : 'python/bin/python3')
    : (process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
  const python = path.resolve((!bundled && env.REROLL_DESKTOP_PYTHON) || path.join(base, relative));
  if (!existsSync(python) || !existsSync(path.join(project, 'backend', 'infinite_canvas', '__main__.py'))) {
    throw new Error('The Reroll Python runtime is unavailable');
  }
  return {project, python, ...(projectDir ? {base} : {})};
}

export function installationId(stateDir, project) {
  const file = path.join(stateDir, 'installation-id');
  try {
    const id = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    if (!/^[0-9a-f]{24}$/.test(id)) throw new Error('Invalid Reroll installation ID');
    return id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Preserve the Python Path.resolve() identity on the first upgrade, even
  // when a later installation moves to a different location.
  const id = createHash('sha256').update(realpathSync.native(project), 'utf8').digest('hex').slice(0, 24);
  writeAtomic(file, id + '\n');
  return id;
}

function childEnvironment(base, stateDir, runtime, settings, control, port) {
  const env = {...base};
  for (const key of Object.keys(env)) {
    if (/^PYTHON|^VIRTUAL_ENV$|^__PYVENV_LAUNCHER__$|^INFINITE_CANVAS_(SUPERVISOR_FD|INSTALLATION_ID|PROJECT_DIR|DESKTOP_CONTROL_DIR)$/i.test(key)) delete env[key];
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
    INFINITE_CANVAS_INSTALLATION_ID: installationId(stateDir, runtime.base ?? runtime.project),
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

function readControl(file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 4096) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

const maintenanceError = code => Object.assign(new Error(code), {code});

async function requestUpdateShutdown(record, timeoutMs, progress, {force = false} = {}) {
  const request = path.join(record.control, 'control-request.json');
  const receipt = path.join(record.control, 'control-receipt.json');
  const request_id = randomUUID();
  const action = force ? 'force_shutdown_for_update' : 'shutdown_for_update';
  const cancel_active = Boolean(force);
  const deadline = performance.now() + timeoutMs + 2000;
  let lastReceipt;
  if (record.result || existsSync(request) || existsSync(path.join(record.control, 'restart'))) {
    throw maintenanceError('HOST_BUSY');
  }
  writeAtomic(request, JSON.stringify({request_id, action, cancel_active, timeout_ms: timeoutMs}));
  try {
    while (true) {
      // Read once more after exit. A fast host can publish the receipt and exit
      // between two polls. An exit code alone never authorizes installation.
      const data = readControl(receipt);
      const matches = data?.request_id === request_id && data.action === action;
      if (matches) {
        const {state, blocking_count, blocking_reasons, updated_at} = data;
        if (!Number.isSafeInteger(blocking_count) || blocking_count < 0
            || !Array.isArray(blocking_reasons) || !blocking_reasons.every(reason => isLabel(reason, 100))
            || typeof updated_at !== 'string' || !Number.isFinite(Date.parse(updated_at))) throw maintenanceError('HOST_REJECTED');
        const changes = JSON.stringify([state, blocking_count, blocking_reasons]);
        if (changes !== lastReceipt) progress({state, blocking_count, blocking_reasons});
        lastReceipt = changes;
        if (state === 'timeout') throw maintenanceError('HOST_TIMEOUT');
        if (state === 'rejected' && blocking_reasons.some(reason => reason === 'workspace_move' || reason === 'workspace_switch')) {
          throw maintenanceError('HOST_WORKSPACE_BUSY');
        }
        if (state === 'accepted' && !blocking_count && !blocking_reasons.length) record.shutdownAccepted = true;
        else if (state !== 'waiting' || record.shutdownAccepted) throw maintenanceError('HOST_REJECTED');
      }
      if (performance.now() >= deadline) throw maintenanceError('HOST_TIMEOUT');
      if (record.result) {
        if (matches && data.state === 'accepted' && record.result.code === 0 && !record.result.signal) return;
        throw maintenanceError('HOST_EXIT');
      }
      await waitForExit(record, 100);
    }
  } finally {
    // Withdraw an unread request from a stalled or older runtime. Never use
    // the ordinary stop path here, since it can eventually terminate Python.
    if (readControl(request)?.request_id === request_id) rmSync(request, {force: true});
  }
}

export class HostManager {
  #state = INITIAL;
  #target = null;
  #record = null;
  #work = Promise.resolve();
  #operation = null;
  #restartTimes = [];
  #updating = false;
  #projectDir;

  constructor({stateDir, env = process.env, resources = process.resourcesPath, packaged, projectDir,
    fixedPort = false, verifyActive = () => {}, change = () => {}}) {
    this.#projectDir = projectDir;
    Object.assign(this, {stateDir, env, resources, packaged, fixedPort, change, verifyActive});
    this.log = path.join(stateDir, 'host-runtime.log');
  }

  get state() {
    return this.#state;
  }

  #validateSettings(config) {
    if (config.role !== 'host') throw new Error('Only the host edition can start Python');
    const {team_id, team_name, preferred_port} = config.host;
    if (!isTeamId(team_id) || !isLabel(team_name) || !team_name.trim() || !isPort(preferred_port)) {
      throw new Error('Enter a valid team name and host port');
    }
    return {team_id, team_name, preferred_port};
  }

  async start(config) {
    if (this.#updating) throw maintenanceError('HOST_BUSY');
    const settings = this.#validateSettings(config);
    if (this.#target && JSON.stringify(this.#target.settings) === JSON.stringify(settings)) {
      if (this.#operation) return this.#operation;
      if (this.#state.host && this.#state.phase === 'running') return this.#state.host;
    }
    return this.#replace(settings);
  }

  async restart() {
    if (this.#updating) throw maintenanceError('HOST_BUSY');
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

  stop({waitForShutdown = false} = {}) {
    if (this.#updating) return Promise.reject(maintenanceError('HOST_BUSY'));
    this.#target?.controller.abort();
    this.#target = null;
    if (this.#state.phase !== 'stopped') this.#set({phase: 'stopping', host: null, error: null});
    return this.#enqueue(async () => {
      await this.#stopRecord({waitForShutdown});
      this.#set(INITIAL);
    });
  }

  async shutdownForUpdate({timeoutMs = 30000, progress = () => {}, force = false} = {}) {
    return this.#maintenance(timeoutMs, () => this.#drain(timeoutMs, progress, {force}));
  }

  async #maintenance(timeoutMs, operation) {
    if (this.#updating || this.#operation || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 0x7fffffff
        || !['running', 'stopped', 'failed'].includes(this.#state.phase)) throw maintenanceError('HOST_BUSY');
    this.#updating = true;
    try {
      return await this.#enqueue(operation);
    } finally {
      this.#updating = false;
    }
  }

  async #drain(timeoutMs, progress, {force = false} = {}) {
    const record = this.#record;
    if (!record && !this.#state.host) return;
    if (!record || record.result || this.#state.phase !== 'running') throw maintenanceError('HOST_BUSY');
    const previous = this.#state;
    this.#set({...previous, phase: 'draining'});
    try {
      if (!force) {
        await requestUpdateShutdown(record, timeoutMs, progress);
        return;
      }
      try {
        await requestUpdateShutdown(record, Math.min(timeoutMs, 8000), progress, {force: true});
        return;
      } catch (error) {
        // Never force-stop an active workspace migration or switch.
        if (error.code === 'HOST_WORKSPACE_BUSY') throw error;
        this.#log(`Force update shutdown fallback after ${error.code || 'ERROR'}`);
        this.#target?.controller.abort();
        this.#target = null;
        await this.#stopRecord(true);
        this.#set(INITIAL);
      }
    } finally {
      if (record.result) {
        this.#target?.controller.abort();
        this.#target = null;
        if (this.#record === record) this.#reap(record);
        this.#set(INITIAL);
      } else if (this.#record === record) {
        this.#set(previous);
      }
    }
  }

  async applyOverlay({config, overlayStore, version, release_sequence, timeoutMs = 30000,
    progress = () => {}, verifyRuntime = () => {}, force = false}) {
    return this.#maintenance(timeoutMs, async () => {
      let settings;
      try {
        settings = this.#validateSettings(config);
      } catch {
        throw maintenanceError('HOST_OFFLINE');
      }
      const {host} = this.#state;
      const active = overlayStore.getActiveRuntime();
      if (!releaseSequence(version) || release_sequence !== releaseSequence(version)
          || release_sequence <= active.release_sequence) throw maintenanceError('HOST_REJECTED');
      let expected;
      if (host && this.#record) {
        const runningSettings = this.#target?.settings;
        if (!runningSettings || settings.team_id !== runningSettings.team_id) {
          throw maintenanceError('HOST_OFFLINE');
        }
        settings = runningSettings;
        let status;
        try {
          status = await verifyHost(host.status.baseUrl, settings.team_id);
        } catch {
          if (!force) throw maintenanceError('HOST_BUSY');
          // A wedged host cannot serve /api/runtime/status; rely on its verified boot status.
          status = host.status;
        }
        const {installation_id, stage, app_version} = status;
        if (active.version !== app_version
            || installation_id !== host.status.installation_id
            || installation_id !== installationId(this.stateDir, this.#record.base)) throw maintenanceError('HOST_REJECTED');
        expected = {team_id: settings.team_id, installation_id, port: host.port,
          requireReady: stage !== 'setup_required' || Boolean(config.host.workspace_dir)};
        await this.#drain(timeoutMs, progress, {force});
      } else {
        if (this.#record) throw maintenanceError('HOST_BUSY');
        const resolved = resolveBackend(this.env, this.resources, this.packaged, active.projectDir);
        mkdirSync(this.stateDir, {recursive: true, mode: 0o700});
        const installation_id = installationId(this.stateDir, resolved.base ?? resolved.project);
        const requireReady = existsSync(path.join(this.stateDir, 'workspace-storage.json'));
        expected = {team_id: settings.team_id, installation_id, port: null, requireReady};
      }
      const boot = async (runtime, phase, deadline) => {
        this.#set({phase, host: null, error: null});
        progress({state: phase});
        await verifyRuntime(runtime);
        if (performance.now() >= deadline) throw maintenanceError('TRIAL_TIMEOUT');
        const target = {settings, controller: new AbortController()};
        this.#target = target;
        this.#restartTimes = [];
        await this.#boot(target, {
          ...expected, version: runtime.version, projectDir: runtime.projectDir, deadline,
          commit: () => {
            if (phase === 'trial') overlayStore.commitTrial(version);
            this.#projectDir = runtime.projectDir;
          },
        });
      };
      try {
        const deadline = performance.now() + BOOT_TIMEOUT;
        const projectDir = overlayStore.beginTrial(version, release_sequence);
        await boot({mode: 'overlay', projectDir, version, release_sequence}, 'trial', deadline);
        return {status: 'updated', runtime: overlayStore.getActiveRuntime()};
      } catch (error) {
        this.#log('Trial failed, reverting to the previous release');
        try {
          if (this.#record) throw maintenanceError('HOST_BUSY');
          const fallback = overlayStore.abortTrial(version, error.code || 'TRIAL_FAILED');
          await boot(fallback, 'rolling-back', performance.now() + BOOT_TIMEOUT);
          return {status: 'rolled-back', runtime: fallback};
        } catch {
          this.#target = null;
          this.#set({phase: 'failed', host: null, error: null});
          return {status: 'repair-required'};
        }
      }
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

  async #boot(target, trial = null) {
    const {settings, controller} = target;
    const signal = trial ? AbortSignal.any([controller.signal,
      AbortSignal.timeout(Math.max(0, Math.floor(trial.deadline - performance.now())))]) : controller.signal;
    try {
      signal.throwIfAborted();
      if (!trial) this.verifyActive();
      const runtime = resolveBackend(this.env, this.resources, this.packaged, trial?.projectDir ?? this.#projectDir);
      mkdirSync(this.stateDir, {recursive: true, mode: 0o700});
      const first = trial?.port ?? settings.preferred_port;
      const last = Math.min(first + (trial?.port || this.fixedPort ? 1 : PORT_COUNT), 65536);
      for (let next = first; next < last;) {
        signal.throwIfAborted();
        const port = await findAvailablePort(next, last - next);
        next = port + 1;
        signal.throwIfAborted();
        const record = this.#spawn(runtime, settings, port);
        this.#record = record;
        const result = await this.#awaitHealth(record, settings, signal, trial);
        if (result === 'port-in-use') {
          this.#log(`Port ${port} was claimed after the probe, trying the next port`);
          await this.#stopRecord();
          continue;
        }
        if (this.#record !== record || record.result) throw new Error('The Python host stopped during startup');
        const host = {pid: record.child.pid, port, status: result};
        if (trial) {
          signal.throwIfAborted();
          if (performance.now() >= trial.deadline) throw maintenanceError('TRIAL_TIMEOUT');
          trial.commit();
        }
        this.#set({phase: 'running', host, error: null});
        record.closed.then(exit => this.#enqueue(() => this.#onExit(record, target, exit))).catch(() => {});
        return host;
      }
      throw new Error('No local host port is available');
    } catch (error) {
      await this.#stopRecord({allowForce: !trial});
      if (trial) throw error;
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
      const record = {child, control, port, base: runtime.base ?? runtime.project, result: null};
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

  async #awaitHealth(record, settings, signal, trial) {
    const origin = `http://127.0.0.1:${record.port}/`;
    const deadline = performance.now() + BOOT_TIMEOUT;
    while (performance.now() < deadline) {
      signal.throwIfAborted();
      if (record.result) {
        if (existsSync(path.join(record.control, 'port-in-use'))) return 'port-in-use';
        throw new Error(record.result.spawnError ? 'Could not start the Python runtime' : 'The Python host exited during startup');
      }
      if (existsSync(path.join(record.control, 'listening'))) {
        const status = trial ? await verifyTrialHost({...trial, port: record.port}, signal)
          : await verifyHost(origin, settings.team_id, {signal}).catch(() => null);
        signal.throwIfAborted();
        if (canOpenCanvas(status)) return status;
      }
      await delay(100, undefined, {signal});
    }
    throw new Error('The Reroll host did not become ready');
  }

  async #stopRecord({allowForce = true, waitForShutdown = false} = {}) {
    const record = this.#record;
    if (!record) return;
    if (!record.result) {
      try { writeFileSync(path.join(record.control, 'stop'), '', {mode: 0o600}); } catch {}
      if (waitForShutdown) {
        await record.closed;
      } else if (!await waitForExit(record, 5000)) {
        if (!allowForce) throw maintenanceError('HOST_BUSY');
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
    if (record.shutdownAccepted) {
      // Even a late exit after the install deadline cannot turn into a restart.
      this.#target = null;
      this.#set(INITIAL);
      return;
    }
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
