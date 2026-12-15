import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createGunzip} from 'node:zlib';

export const MAX_APP_TREE_BYTES = 2 * 1024 ** 2;
export const MAX_APP_BUNDLE_BYTES = 64 * 1024 ** 2;
export const MAX_UNPACKED_APP_BYTES = 128 * 1024 ** 2;
const MAX_FILE_BYTES = MAX_APP_BUNDLE_BYTES;
const TREE_FILE = 'app-tree.json';
const META = ['version', 'release_sequence', 'tree_sha256', 'file_count', 'unpacked_bytes'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = data => createHash('sha256').update(data).digest('hex');

function check(condition, code = 'INVALID_APP_TREE') {
  if (!condition) throw Object.assign(new Error(code), {code});
}

// Same release numbering as config.mjs. Keep this module independent of the shell.
function sequence(value) {
  const match = typeof value === 'string' && /^(\d{4})\.(\d{2})\.(\d{2})\.([1-9]\d?)$/.exec(value);
  if (!match) return null;
  const [, year, month, day, revision] = match.map(Number);
  if (year < 2000 || year > 2255 || month < 1 || month > 12 || day < 1
      || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  return year * 1_000_000 + month * 10_000 + day * 100 + revision;
}

const byPath = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Python orders strings by Unicode code point (like UTF-8 bytes, unlike JS UTF-16).
// json.dumps defaults to ASCII escapes, including a pair of escapes for astral characters.
function canonicalJson(value) {
  return JSON.stringify(value, (_, item) => record(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
    .replace(/[\x7f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function computeTreeSha256(files) {
  return sha256(canonicalJson([...files].sort(byPath)));
}

// Mirror build_desktop_backend.copy_project, including the optional MCP tool.
const projectFiles = new Set(['VERSION', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'requirements.lock.txt']);
const projectDirs = new Set(['backend', 'resources', 'static']);
const excludedNames = new Set([
  '.aws', '.cache', '.codex', '.coverage', '.ds_store', '.env', '.git', '.git-credentials', '.reroll-desktop-compat.json',
  '.hg', '.idea', '.lock', '.ssh', '.mypy_cache', '.netrc', '.npmrc', '.pypirc', '.pytest_cache',
  '.ruff_cache', '.scratch', '.svn', '.test-venv', '.venv', '.vscode', '__pycache__', 'credentials',
  'assets', 'data', 'desktop.ini', 'global_config.json', 'history.json', 'host-state', 'id_ed25519',
  'id_rsa', 'instance-state', 'local-state', 'logs', 'node_modules', 'openai-gpt-account-auth.json',
  'secrets', 'thumbs.db', 'venv',
]);
const excludedExtensions = new Set([
  '.db', '.egg-info', '.icapi', '.jks', '.key', '.keystore', '.log', '.p12', '.pem', '.pfx', '.pyc',
  '.pyo', '.sqlite', '.sqlite3', '.swp',
]);

function excluded(name) {
  name = name.toLowerCase();
  return excludedNames.has(name) || excludedExtensions.has(path.posix.extname(name))
    || /^(\.coverage\.|\.env\.|\._|_self_restart\.)|(\.sqlite3?-(wal|shm)|~)$/.test(name);
}

function projectPath(name, directory) {
  const parts = name.split('/');
  if (parts.length === 1 && projectFiles.has(name)) return !directory;
  if (parts.some(excluded)) return false;
  if (projectDirs.has(parts[0])) return directory || parts.length > 1;
  if (parts[0] !== 'tools') return false;
  if (parts.length === 1) return directory;
  return parts[1] === 'reroll-mcp' && (directory || parts.length > 2)
    && !['build', 'dist', 'tests'].includes(parts[2]);
}

function safePath(name) {
  check(typeof name === 'string' && name.isWellFormed() && Buffer.byteLength(name) <= 4096
    && !/[\x00-\x1f\x7f-\x9f\\:*?"<>|]/.test(name), 'INVALID_APP_PATH');
  const parts = name.split('/');
  check(parts.length <= 64 && parts.every(part => part && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)), 'INVALID_APP_PATH');
  return parts;
}

// Register implicit directories too, so A/x and a/y or a and a/x cannot coexist.
function registerPath(index, name, directory) {
  const parts = safePath(name);
  let prefix = '';
  for (const part of parts) {
    prefix = prefix ? prefix + '/' + part : part;
    const key = prefix.normalize('NFC').toLowerCase();
    const found = index.get(key);
    const explicit = prefix === name;
    const dir = !explicit || directory;
    if (found) {
      check(found.prefix === prefix && found.dir && dir && !(explicit && found.explicit), 'DUPLICATE_APP_PATH');
      if (explicit) found.explicit = true;
    } else {
      index.set(key, {prefix, dir, explicit});
    }
  }
}

function validateTree(tree, expected) {
  check(record(tree) && Object.keys(tree).length === 8 && tree.schema_version === 1
    && tree.product === 'reroll-desktop' && sequence(tree.version) && sequence(tree.version) === tree.release_sequence
    && digest(tree.tree_sha256) && Array.isArray(tree.files) && tree.file_count === tree.files.length
    && tree.file_count > 0 && Number.isSafeInteger(tree.unpacked_bytes) && tree.unpacked_bytes >= 0
    && tree.unpacked_bytes <= MAX_UNPACKED_APP_BYTES && record(expected) && META.every(k => tree[k] === expected[k]));
  const index = new Map();
  let total = 0;
  let last;
  for (const file of tree.files) {
    check(record(file) && Object.keys(file).length === 4 && digest(file.sha256)
      && (file.mode === '0644' || file.mode === '0755') && Number.isSafeInteger(file.size)
      && file.size >= 0 && file.size <= MAX_FILE_BYTES);
    registerPath(index, file.path, false);
    check(projectPath(file.path, false) && (!last || byPath(last, file) < 0));
    if (file.path === 'VERSION') {
      check(['', '\n', '\r\n'].some(end =>
        file.size === tree.version.length + end.length && file.sha256 === sha256(tree.version + end)), 'INVALID_VERSION');
    }
    total += file.size;
    last = file;
  }
  check(total === tree.unpacked_bytes && computeTreeSha256(tree.files) === tree.tree_sha256);
  return tree;
}

function decode(bytes) {
  try {
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    check(false, 'INVALID_UTF8');
  }
}

export function parseAndVerifyAppTree(bytes, expectedMeta) {
  check(bytes instanceof Uint8Array && bytes.length <= MAX_APP_TREE_BYTES);
  let tree;
  try {
    tree = JSON.parse(decode(bytes));
  } catch {
    check(false);
  }
  return validateTree(tree, expectedMeta);
}

function directory(dir, create = false) {
  if (create && !fs.lstatSync(dir, {throwIfNoEntry: false})) fs.mkdirSync(dir, {mode: 0o700});
  check(fs.lstatSync(dir).isDirectory(), 'INVALID_APP_DIRECTORY');
  return dir;
}

// lstat on the leaf alone follows links in its parents. The standard macOS
// /var and /tmp aliases are also allowed by build_desktop_backend.physical_path.
function physicalDirectory(dir, create = false) {
  const full = path.resolve(dir);
  let current = path.parse(full).root;
  for (const part of full.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    if (process.platform === 'darwin' && ['/var', '/tmp'].includes(current)
        && fs.realpathSync(current) === '/private' + current) continue;
    directory(current, create);
  }
  return full;
}

function openRegular(file, maxBytes) {
  const before = fs.lstatSync(file);
  check(before.isFile() && before.nlink === 1, 'INVALID_APP_FILE');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const info = fs.fstatSync(fd);
    check(info.isFile() && info.nlink === 1 && before.dev === info.dev && before.ino === info.ino, 'INVALID_APP_FILE');
    check(info.size <= maxBytes, 'INVALID_APP_SIZE');
    return {fd, info};
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// Bound reads even if a local file grows after the size check.
function readRegular(file, maxBytes) {
  const {fd, info} = openRegular(file, maxBytes);
  try {
    const data = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < data.length) {
      const n = fs.readSync(fd, data, offset, data.length - offset);
      check(n > 0, 'INVALID_APP_SIZE');
      offset += n;
    }
    const after = fs.fstatSync(fd);
    check(info.size === after.size && info.mtimeMs === after.mtimeMs && after.nlink === 1, 'INVALID_APP_FILE');
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function targetDirectories(files) {
  const directories = new Set();
  for (const {path: name} of files) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) directories.add(name.slice(0, i));
  }
  return directories;
}

// Windows checkouts do not carry POSIX executable bits. A staged overlay
// includes its logical modes. The original embedded project only has a
// fingerprint, so reconstruct its two Git executables and check that digest.
function restoreWindowsModes(root, files) {
  const metadata = path.join(root, TREE_FILE);
  if (fs.lstatSync(metadata, {throwIfNoEntry: false})) {
    const tree = JSON.parse(decode(readRegular(metadata, MAX_APP_TREE_BYTES)));
    validateTree(tree, tree);
    const modes = new Map(tree.files.map(file => [file.path, file.mode]));
    for (const file of files) file.mode = modes.get(file.path) ?? '0644';
    return;
  }
  if (files.some(file => file.path === 'backend/launcher.py')) {
    for (const file of files) {
      if (file.path === 'backend/main.py' || file.path === 'backend/launcher.py') file.mode = '0755';
    }
  }
}

function scanProject(root, tree, allowMetadata) {
  const expected = tree && new Map(tree.files.map(file => [file.path, file]));
  const directories = tree && targetDirectories(tree.files);
  const files = [];
  const index = new Map();
  let total = 0;
  function walk(dir, parent) {
    for (const part of fs.readdirSync(dir)) {
      const name = parent ? parent + '/' + part : part;
      const local = path.join(dir, part);
      const info = fs.lstatSync(local);
      if (allowMetadata && name === TREE_FILE) {
        parseAndVerifyAppTree(readRegular(local, MAX_APP_TREE_BYTES), tree);
        continue;
      }
      if (!tree && !projectPath(name, true) && !projectPath(name, false)) continue;
      check(info.isFile() || info.isDirectory(), 'INVALID_APP_FILE');
      registerPath(index, name, info.isDirectory());
      check(projectPath(name, info.isDirectory()), 'UNEXPECTED_APP_PATH');
      if (info.isDirectory()) {
        check(!tree || directories.has(name), 'UNEXPECTED_APP_PATH');
        walk(local, name);
        continue;
      }
      const target = expected?.get(name);
      check(!tree || target, 'UNEXPECTED_APP_PATH');
      total += info.size;
      check(info.size <= MAX_FILE_BYTES && total <= MAX_UNPACKED_APP_BYTES
        && (!target || target.size === info.size), 'INVALID_APP_SIZE');
      // NTFS does not persist POSIX execute bits. Use the verified manifest's logical mode there.
      const mode = process.platform === 'win32' ? target?.mode ?? '0644' : info.mode & 0o111 ? '0755' : '0644';
      if (target && process.platform !== 'win32') {
        check((info.mode & 0o7777) === parseInt(target.mode, 8), 'INVALID_APP_MODE');
      }
      const hash = sha256(readRegular(local, info.size));
      check(!target || target.sha256 === hash, 'APP_HASH_MISMATCH');
      files.push({path: name, mode, size: info.size, sha256: hash});
    }
  }
  walk(physicalDirectory(root), '');
  check(files.length && (!tree || files.length === tree.file_count), 'MISSING_APP_FILE');
  if (!tree && process.platform === 'win32') restoreWindowsModes(root, files);
  const hash = computeTreeSha256(files);
  check(!tree || hash === tree.tree_sha256, 'APP_HASH_MISMATCH');
  return hash;
}

export function scanDirectoryTree(projectDir, expectedTree = null) {
  try {
    if (expectedTree !== null) validateTree(expectedTree, expectedTree);
    const tree_sha256 = scanProject(projectDir, expectedTree, expectedTree !== null);
    return {ok: true, tree_sha256, reason: null};
  } catch (error) {
    return {ok: false, tree_sha256: null, reason: error.code || 'INVALID_APP_TREE'};
  }
}

const BLOCK = 512;
const MAX_PAX_BYTES = 64 * 1024;
const MAX_TAR_METADATA = 32 * 1024 ** 2; // Headers, per-entry padding, PAX records and end markers.
const zero = bytes => bytes.every(byte => byte === 0);

// Only pull what the current tar field needs. In particular, never drain an
// unbounded gzip stream after encountering the two tar end blocks.
class TarReader {
  #chunk = Buffer.alloc(0);
  #remaining = MAX_TAR_METADATA;

  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  async read(size, content = false) {
    if (!content) {
      this.#remaining -= size;
      check(this.#remaining >= 0, 'INVALID_APP_SIZE');
    }
    const data = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      if (!this.#chunk.length) {
        const next = await this.iterator.next();
        check(!next.done, 'INCOMPLETE_APP_ARCHIVE');
        this.#chunk = next.value;
      }
      const copied = this.#chunk.copy(data, offset);
      this.#chunk = this.#chunk.subarray(copied);
      offset += copied;
    }
    return data;
  }

  async padding(size) {
    if (size % BLOCK) check(zero(await this.read(BLOCK - size % BLOCK)), 'INVALID_TAR_PADDING');
  }

  async finish() {
    check(zero(await this.read(BLOCK)), 'INVALID_TAR_END');
    let tail = 0;
    for (;;) {
      tail += this.#chunk.length;
      check(tail <= MAX_PAX_BYTES && tail <= this.#remaining && zero(this.#chunk), 'INVALID_TAR_END');
      const next = await this.iterator.next();
      if (next.done) break;
      this.#chunk = next.value;
    }
    check(tail % BLOCK === 0, 'INVALID_TAR_END');
  }
}

function field(bytes) {
  const end = bytes.indexOf(0);
  if (end === -1) return decode(bytes);
  check(zero(bytes.subarray(end)), 'INVALID_TAR_HEADER');
  return decode(bytes.subarray(0, end));
}

function octal(bytes) {
  const text = bytes.toString('latin1');
  check(/^ *[0-7]+[\x00 ]*$/.test(text), 'INVALID_TAR_HEADER');
  return parseInt(text, 8);
}

function tarHeader(bytes) {
  const checksum = bytes.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
  check(checksum === octal(bytes.subarray(148, 156)) && bytes.toString('latin1', 257, 265) === 'ustar\0' + '00'
    && zero(bytes.subarray(157, 257)), 'INVALID_TAR_HEADER');
  const type = String.fromCharCode(bytes[156]);
  check(['0', '\0', '5', 'x'].includes(type), 'INVALID_TAR_TYPE');
  const prefix = field(bytes.subarray(345, 500));
  const name = field(bytes.subarray(0, 100));
  check(name, 'INVALID_TAR_HEADER');
  return {
    name: prefix ? prefix + '/' + name : name, type,
    mode: octal(bytes.subarray(100, 108)), size: octal(bytes.subarray(124, 136)),
  };
}

// Lengths are byte counts, not JS string lengths. Only allow a local path
// override. In particular, never interpret PAX linkpath, size or sparse data.
function paxPath(bytes) {
  let offset = 0;
  let name;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    check(space > offset && space - offset <= 6, 'INVALID_PAX');
    const length = bytes.toString('latin1', offset, space);
    const end = offset + Number(length);
    check(/^[1-9]\d*$/.test(length) && end <= bytes.length && end > space + 2 && bytes[end - 1] === 10, 'INVALID_PAX');
    const line = decode(bytes.subarray(space + 1, end - 1));
    if (line.startsWith('path=')) {
      check(name === undefined, 'INVALID_PAX');
      name = line.slice(5);
    } else {
      check(/^(mtime|atime|ctime)=-?\d+(\.\d+)?$/.test(line), 'INVALID_PAX');
    }
    offset = end;
  }
  check(name, 'INVALID_PAX');
  return name;
}

function memberFile(root, name, create) {
  const parts = name.split('/');
  const leaf = parts.pop();
  let dir = physicalDirectory(root);
  for (const part of parts) dir = directory(path.join(dir, part), create);
  return path.join(dir, leaf);
}

function createTarget(root, file) {
  return fs.openSync(memberFile(root, file.path, true), 'wx', 0o600);
}

async function writeMember(reader, root, file) {
  const hash = createHash('sha256');
  const fd = createTarget(root, file);
  try {
    let left = file.size;
    while (left) {
      const data = await reader.read(Math.min(left, 65536), true);
      hash.update(data);
      fs.writeFileSync(fd, data);
      left -= data.length;
    }
    check(hash.digest('hex') === file.sha256, 'APP_HASH_MISMATCH');
    fs.fchmodSync(fd, parseInt(file.mode, 8));
  } finally {
    fs.closeSync(fd);
  }
}

async function unpack(reader, root, tree) {
  const missing = new Map(tree.files.map(file => [file.path, file]));
  const directories = targetDirectories(tree.files);
  const seen = new Map();
  let pax;
  let total = 0;
  let paxBytes = 0;
  for (;;) {
    const block = await reader.read(BLOCK);
    if (zero(block)) {
      check(!pax, 'INVALID_PAX');
      await reader.finish();
      return missing;
    }
    const {name, type, mode, size} = tarHeader(block);
    if (type === 'x') {
      paxBytes += size;
      check(!pax && size > 0 && size <= MAX_PAX_BYTES && paxBytes <= MAX_APP_TREE_BYTES, 'INVALID_PAX');
      if (name !== '././@PaxHeader') safePath(name);
      pax = paxPath(await reader.read(size));
      await reader.padding(size);
      continue;
    }
    const dir = type === '5';
    const strip = value => dir && value.endsWith('/') ? value.slice(0, -1) : value;
    // Python tarfile replaces non-ASCII characters with '?' in the unused
    // 100-byte fallback. Still reject traversal, absolute names and controls.
    if (pax) {
      const raw = Buffer.byteLength(name) === 100 && name.endsWith('/') ? name.slice(0, -1) : strip(name);
      safePath(raw.replaceAll('?', '_'));
    }
    const relative = strip(pax ?? name);
    pax = undefined;
    registerPath(seen, relative, dir);
    check(mode === 0o644 || mode === 0o755, 'INVALID_APP_MODE');
    if (dir) {
      check(size === 0 && directories.has(relative), 'INVALID_TAR_DIRECTORY');
      continue;
    }
    const file = missing.get(relative);
    total += size;
    check(file && file.size === size && size <= MAX_FILE_BYTES && total <= tree.unpacked_bytes, 'INVALID_APP_MEMBER');
    check(mode === parseInt(file.mode, 8), 'INVALID_APP_MODE');
    await writeMember(reader, root, file);
    await reader.padding(size);
    missing.delete(relative);
  }
}

async function extract(archivePath, root, tree) {
  physicalDirectory(path.dirname(archivePath));
  const {fd, info} = openRegular(archivePath, MAX_APP_BUNDLE_BYTES);
  const source = fs.createReadStream(null, {fd, end: Math.max(0, info.size - 1)});
  const gzip = createGunzip();
  source.on('error', error => gzip.destroy(error));
  source.pipe(gzip);
  try {
    return await unpack(new TarReader(gzip), root, tree);
  } finally {
    source.destroy();
    gzip.destroy();
  }
}

function copyBaseline(base, root, file) {
  const source = memberFile(base, file.path, false);
  const info = fs.lstatSync(source);
  if (process.platform !== 'win32') {
    check((info.mode & 0o111 ? '0755' : '0644') === file.mode, 'INVALID_APP_MODE');
  }
  const data = readRegular(source, file.size);
  check(data.length === file.size && sha256(data) === file.sha256, 'APP_HASH_MISMATCH');
  const fd = createTarget(root, file);
  try {
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, parseInt(file.mode, 8));
  } finally {
    fs.closeSync(fd);
  }
}

const treeMeta = tree => Object.fromEntries(META.map(key => [key, tree[key]]));
const remove = dir => fs.rmSync(dir, {force: true, recursive: true});

function publish(temp, destination) {
  const exists = fs.lstatSync(destination, {throwIfNoEntry: false});
  const displaced = temp + '.old';
  if (exists) fs.renameSync(directory(destination), displaced);
  try {
    fs.renameSync(temp, destination);
  } catch (error) {
    if (exists) fs.renameSync(displaced, destination);
    throw error;
  }
  if (exists) remove(displaced);
}

function atomicWrite(file, state) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(state) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    if (process.platform !== 'win32') {
      const parent = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    fs.rmSync(temporary, {force: true});
  }
}

function readState(file) {
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) return {};
  const data = readRegular(file, MAX_APP_TREE_BYTES);
  try {
    const state = JSON.parse(decode(data));
    if (record(state) && state.schema_version === 1) return state;
  } catch {}
  // Never reconstruct activation from whatever happens to be on disk.
  return {};
}

const runtime = (mode, projectDir, {version, release_sequence, tree_sha256}) =>
  ({mode, projectDir, version, release_sequence, tree_sha256});

export class AppOverlayStore {
  #root;
  #versions;
  #staging;
  #bundledDir;
  #compat;
  #staged = new Map();
  #state;
  #runtime;

  constructor({dataDir, bundledDir, bundledCompat}) {
    check(sequence(bundledCompat?.version) && sequence(bundledCompat.version) === bundledCompat.release_sequence,
      'INVALID_VERSION');
    this.#compat = {...bundledCompat};
    this.#bundledDir = path.resolve(bundledDir);
    const updates = directory(path.join(physicalDirectory(dataDir, true), 'updates'), true);
    this.#root = directory(path.join(updates, 'overlays'), true);
    this.#versions = directory(path.join(this.#root, 'versions'), true);
    this.#staging = directory(path.join(this.#root, 'staging'), true);
  }

  #verifyOverlay(version, meta) {
    check(sequence(version) && meta?.version === version && meta.release_sequence === sequence(version), 'INVALID_VERSION');
    const projectDir = directory(path.join(physicalDirectory(this.#versions), version));
    const bytes = readRegular(path.join(projectDir, TREE_FILE), MAX_APP_TREE_BYTES);
    const tree = parseAndVerifyAppTree(bytes, meta);
    check(bytes.equals(Buffer.from(canonicalJson(tree) + '\n')));
    scanProject(projectDir, tree, true);
    return runtime('overlay', projectDir, meta);
  }

  #verifyBundled() {
    const {app_tree_sha256} = this.#compat;
    const result = scanDirectoryTree(this.#bundledDir);
    check(result.ok && (app_tree_sha256 === undefined || result.tree_sha256 === app_tree_sha256), 'INVALID_BASELINE');
    const version = readRegular(path.join(this.#bundledDir, 'VERSION'), 64);
    check(decode(version).replace(/\r?\n$/, '') === this.#compat.version, 'INVALID_VERSION');
    this.#compat.app_tree_sha256 ??= result.tree_sha256;
    return runtime('bundled', this.#bundledDir, {...this.#compat, tree_sha256: result.tree_sha256});
  }

  #save(active, previous, pending, failed_versions) {
    const {shell_hash, runtime_compat_hash, protocol_version} = this.#compat;
    const state = {
      schema_version: 1, shell_hash, runtime_compat_hash, protocol_version,
      active_version: active?.version ?? null, previous_version: previous?.version ?? null,
      active, previous, pending, failed_versions,
    };
    atomicWrite(path.join(physicalDirectory(this.#root), 'active.json'), state);
    this.#state = state;
  }

  #prune() {
    this.#staged.clear();
    const {active_version, previous_version} = this.#state;
    // Cleanup follows the durable pointer switch. A locked file on Windows
    // can wait for next boot without turning a committed update into a failure.
    for (const root of [this.#versions, this.#staging]) {
      try {
        for (const name of fs.readdirSync(physicalDirectory(root))) {
          if (root === this.#versions && (!sequence(name) || name === active_version || name === previous_version)) continue;
          remove(path.join(root, name));
        }
      } catch {}
    }
  }

  // Boot, failed trials and runtime failures all use the same verification
  // order. Only confirmed versions pinned in active.json are rollback targets.
  #recover(state, failedVersion) {
    const failed = new Set(Array.isArray(state.failed_versions) ? state.failed_versions.filter(sequence) : []);
    if (failedVersion) failed.add(failedVersion);
    const compat = this.#compat;
    const compatible = ['shell_hash', 'runtime_compat_hash', 'protocol_version'].every(k => state[k] === compat[k]);
    const usable = version => compatible && sequence(version) > compat.release_sequence && !failed.has(version);
    let active = null;
    let previous = null;
    let verified = null;
    if (compatible && sequence(state.active_version) > compat.release_sequence) {
      const prior = state.previous_version;
      const canRevert = usable(prior) && sequence(prior) < sequence(state.active_version);
      const candidates = [[state.active_version, state.active]];
      if (canRevert) candidates.push([prior, state.previous]);
      for (const [version, meta] of candidates) {
        if (!usable(version)) continue;
        try {
          verified = this.#verifyOverlay(version, meta);
          active = treeMeta(meta);
          if (version !== prior && canRevert && state.previous?.version === prior) previous = treeMeta(state.previous);
          break;
        } catch {
          failed.add(version);
        }
      }
    }
    if (!verified) {
      try { verified = this.#verifyBundled(); } catch {}
    }
    this.#save(active, previous, null, [...failed]);
    this.#runtime = verified;
    this.#prune();
    return verified;
  }

  reconcileOnBoot() {
    const state = readState(path.join(physicalDirectory(this.#root), 'active.json'));
    const pending = state.pending?.version;
    const crashVersion = sequence(pending) && pending !== state.active_version && pending !== state.previous_version
      ? pending : null;
    const verified = this.#recover(state, crashVersion);
    if (!verified) return {ok: false, repairRequired: true};
    const failedVersion = crashVersion
      ?? (this.#state.failed_versions.includes(state.active_version) ? state.active_version : null);
    return {...verified, activeVersion: this.#state.active_version, previousVersion: this.#state.previous_version,
      failedVersions: [...this.#state.failed_versions], recoveredFromCrash: !!crashVersion, failedVersion};
  }

  getActiveRuntime() {
    if (!this.#state) this.reconcileOnBoot();
    check(this.#runtime, 'REPAIR_REQUIRED');
    return {...this.#runtime};
  }

  isFailedVersion(version) {
    if (!this.#state) this.reconcileOnBoot();
    return this.#state.failed_versions.includes(version);
  }

  selectBundlePlan({full, delta, tree}, currentTreeSha256) {
    if (!this.#state) this.reconcileOnBoot();
    const current = this.#runtime;
    if (delta && current && digest(currentTreeSha256) && delta.base_version === current.version
        && delta.base_release_sequence === current.release_sequence && current.tree_sha256 === currentTreeSha256
        && currentTreeSha256 === delta.base_tree_sha256) {
      try {
        const actual = this.#state.active ? this.#verifyOverlay(current.version, this.#state.active) : this.#verifyBundled();
        if (actual.tree_sha256 === currentTreeSha256) return {kind: 'delta', asset: delta, treeAsset: tree};
      } catch {} // A stale or changed base always takes the independently verified full package.
    }
    return {kind: 'full', asset: full, treeAsset: tree};
  }

  #checkCandidate(version, release_sequence) {
    if (!this.#state) this.reconcileOnBoot();
    check(sequence(version) && sequence(version) === release_sequence, 'INVALID_VERSION');
    check(!this.#state.pending && release_sequence > (this.#state.active?.release_sequence ?? this.#compat.release_sequence)
      && version !== this.#state.active_version && version !== this.#state.previous_version, 'INVALID_APP_CANDIDATE');
  }

  async stageOverlay({version, release_sequence, tree, archivePath, mode, baseProjectDir}) {
    this.#checkCandidate(version, release_sequence);
    check(mode === 'full' || (mode === 'delta' && baseProjectDir), 'INVALID_APP_MODE');
    if (mode === 'delta') baseProjectDir = physicalDirectory(baseProjectDir);
    check(tree?.version === version && tree.release_sequence === release_sequence);
    const metadata = Buffer.from(canonicalJson(tree) + '\n');
    // Snapshot input so the caller cannot change a target path across an await.
    tree = parseAndVerifyAppTree(metadata, tree);
    const temp = path.join(physicalDirectory(this.#staging), version + '-' + randomUUID());
    const projectDir = path.join(physicalDirectory(this.#versions), version);
    fs.mkdirSync(temp, {mode: 0o700});
    try {
      const missing = await extract(archivePath, temp, tree);
      check(mode === 'delta' || missing.size === 0, 'MISSING_APP_FILE');
      if (missing.size) physicalDirectory(baseProjectDir);
      for (const file of missing.values()) copyBaseline(baseProjectDir, temp, file);
      scanProject(temp, tree, false);
      fs.writeFileSync(path.join(temp, TREE_FILE), metadata, {flag: 'wx', mode: 0o600});
      this.#checkCandidate(version, release_sequence);
      physicalDirectory(this.#versions);
      publish(temp, projectDir);
      this.#staged.set(version, treeMeta(tree));
      return {version, release_sequence, projectDir, tree_sha256: tree.tree_sha256};
    } finally {
      physicalDirectory(this.#staging);
      remove(temp);
    }
  }

  beginTrial(version, release_sequence) {
    this.#checkCandidate(version, release_sequence);
    const {projectDir} = this.#verifyOverlay(version, this.#staged.get(version));
    const {active, previous, failed_versions} = this.#state;
    this.#save(active, previous, {version, release_sequence, started_at: Date.now()}, failed_versions);
    return projectDir;
  }

  commitTrial(version) {
    check(this.#state?.pending?.version === version && sequence(version), 'INVALID_TRIAL');
    const meta = this.#staged.get(version);
    const verified = this.#verifyOverlay(version, meta);
    this.#save(meta, this.#state.active, null, this.#state.failed_versions.filter(v => v !== version));
    this.#runtime = verified;
    this.#prune();
  }

  abortTrial(version, reason) {
    // Also allow a failed pre-launch verification, before pending could be written.
    check(sequence(version) && this.#staged.has(version)
      && (!this.#state.pending || this.#state.pending.version === version), 'INVALID_TRIAL');
    const fallback = this.#recover(this.#state, version);
    check(fallback, 'REPAIR_REQUIRED');
    return {mode: fallback.mode, version: fallback.version, release_sequence: fallback.release_sequence,
      projectDir: fallback.projectDir};
  }

  rollbackActive(reason) {
    if (!this.#state) this.reconcileOnBoot();
    check(!this.#state.pending, 'INVALID_TRIAL');
    const fallback = this.#state.active_version ? this.#recover(this.#state, this.#state.active_version) : null;
    return {ok: !!fallback, fallback: fallback && {...fallback}, repairRequired: !fallback};
  }
}
