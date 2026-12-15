import {randomUUID} from 'node:crypto';
import {closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const APP_ID = 'com.reroll.canvas';
export const DEFAULT_HOST_PORT = 18420;
export const MAX_UPDATE_DELAY = 7 * 86400000;
export const isTeamId = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export const isPort = value => Number.isInteger(value) && value > 0 && value <= 65535;
export const isLabel = (value, limit = 200) => typeof value === 'string'
  && Buffer.byteLength(value) <= limit && !/[\x00-\x1f\x7f]/.test(value);

export function desktopDataDirectory(env = process.env, platform = process.platform, home = homedir()) {
  if (env.REROLL_DESKTOP_DATA_DIR?.trim()) return path.resolve(env.REROLL_DESKTOP_DATA_DIR.trim());
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_ID);
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), APP_ID);
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), APP_ID);
}

function readOptional(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

function readRecord(file) {
  try {
    return JSON.parse(readOptional(file));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

export function writeAtomic(file, contents) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const parent = openSync(path.dirname(file), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  } finally {
    rmSync(temporary, {force: true});
  }
}

// The product version is independent of Electron's three-component package version.
export function releaseSequence(version) {
  const parts = typeof version === 'string' && /^(\d{4})\.(\d{2})\.(\d{2})\.([1-9]\d?)$/.exec(version);
  if (!parts) return null;
  const [, year, month, day, revision] = parts.map(Number);
  if (year < 2000 || year > 2255 || month < 1 || month > 12 || day < 1
      || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return year * 1_000_000 + month * 10_000 + day * 100 + revision;
}

export function localCheckDate(time) {
  if (!Number.isSafeInteger(time) || time <= 0) return null;
  const date = new Date(time);
  const year = date.getFullYear();
  if (!Number.isFinite(year) || year > 9999) return null;
  const pad = value => String(value).padStart(2, '0');
  return `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function updateSettings(saved) {
  // Epoch milliseconds. A corrupt clock or config must not silence checks indefinitely.
  const now = Date.now();
  const today = localCheckDate(now);
  const latest = today ? now + MAX_UPDATE_DELAY : 0;
  const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= latest ? value : null;
  const last = saved?.last_check_date;
  const pin = saved?.verified_release;
  return {
    // Round-trip local noon to reject dates that JS rolls into the next month.
    last_check_date: today && typeof last === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(last) && last <= today
      && localCheckDate(Date.parse(`${last}T12:00:00`)) === last ? last : null,
    next_check_at: timestamp(saved?.next_check_at),
    remind_after: timestamp(saved?.remind_after),
    dismissed_version: releaseSequence(saved?.dismissed_version) ? saved.dismissed_version : null,
    failure_count: Number.isInteger(saved?.failure_count) && saved.failure_count >= 0 && saved.failure_count <= 10
      ? saved.failure_count : 0,
    verified_release: releaseSequence(pin?.version) && typeof pin.sha256 === 'string' && /^[a-f0-9]{64}$/.test(pin.sha256)
      ? {version: pin.version, sha256: pin.sha256} : null,
  };
}

function normalize(saved, teamId, teamName = '') {
  const host = saved?.host;
  const member = saved?.member;
  const updates = saved?.updates;
  return {
    role: ['host', 'member'].includes(saved?.role) ? saved.role : 'unset',
    language: saved?.language === 'en' ? 'en' : 'zh',
    host: {
      team_id: teamId,
      team_name: isLabel(host?.team_name) ? host.team_name : teamName,
      workspace_dir: typeof host?.workspace_dir === 'string' && path.isAbsolute(host.workspace_dir)
        ? host.workspace_dir : null,
      preferred_port: isPort(host?.preferred_port) ? host.preferred_port : DEFAULT_HOST_PORT,
      minimize_to_tray: host?.minimize_to_tray !== false,
      auto_start: host?.auto_start === true,
    },
    member: {
      bound_team_id: isTeamId(member?.bound_team_id) ? member.bound_team_id.toLowerCase() : null,
      bound_team_name: isLabel(member?.bound_team_name) ? member.bound_team_name : null,
      last_known_url: typeof member?.last_known_url === 'string' && member.last_known_url.length <= 256
        ? member.last_known_url : null,
    },
    updates: updateSettings(updates),
  };
}

export class DesktopConfigStore {
  #config;
  #file;

  constructor(directory) {
    this.hostState = path.join(directory, 'host-state');
    mkdirSync(this.hostState, {recursive: true, mode: 0o700});
    this.#file = path.join(directory, 'desktop-config.json');
    const backup = path.join(directory, 'desktop-team-id');
    const m1 = readRecord(path.join(this.hostState, 'host-identity.json'));
    const saved = readRecord(this.#file);
    const previous = readOptional(backup).trim();
    const m1Id = m1?.version === 1 ? m1.team_id : null;
    const teamId = ([m1Id, previous, saved?.host?.team_id].find(isTeamId) || randomUUID()).toLowerCase();
    if (previous !== teamId) writeAtomic(backup, teamId + '\n');
    const name = isTeamId(m1Id) && isLabel(m1.team_name) ? m1.team_name : '';
    this.#config = normalize(saved, teamId, name);
    if (JSON.stringify(saved) !== JSON.stringify(this.#config)) this.#save(this.#config);
  }

  get value() {
    return structuredClone(this.#config);
  }

  update(patch) {
    const updates = {...this.#config.updates, ...patch.updates};
    this.#save(normalize({...this.#config, ...patch, updates}, this.#config.host.team_id));
    return this.value;
  }

  #save(next) {
    writeAtomic(this.#file, JSON.stringify(next, null, 2) + '\n');
    this.#config = next;
  }
}
