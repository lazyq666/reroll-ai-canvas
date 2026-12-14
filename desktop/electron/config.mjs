import {randomUUID} from 'node:crypto';
import {closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const APP_ID = 'com.reroll.canvas';
export const DEFAULT_HOST_PORT = 18420;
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

function writeAtomic(file, contents) {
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
    updates: {
      dismissed_version: isLabel(updates?.dismissed_version, 64) && updates.dismissed_version.trim()
        ? updates.dismissed_version.trim() : null,
    },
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
    this.#save(normalize({...this.#config, ...patch}, this.#config.host.team_id));
    return this.value;
  }

  #save(next) {
    writeAtomic(this.#file, JSON.stringify(next, null, 2) + '\n');
    this.#config = next;
  }
}
