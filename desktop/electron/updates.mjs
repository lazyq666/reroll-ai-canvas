import {execFile} from 'node:child_process';
import {createHash, createPublicKey, verify} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {
  MAX_APP_TREE_BYTES, MAX_APP_BUNDLE_BYTES, MAX_UNPACKED_APP_BYTES, parseAndVerifyAppTree, scanDirectoryTree,
} from './app-overlay.mjs';
import {localCheckDate, MAX_UPDATE_DELAY, releaseSequence, writeAtomic} from './config.mjs';
import {MAX_INSTALLER_BYTES, readUpdateBytes, updateError} from './update-downloader.mjs';
import {TRUSTED_UPDATE_PUBLIC_KEYS} from './update-keys.mjs';

export const DEFAULT_UPDATE_REPO = 'lazyq666/reroll-ai-canvas';
export const DEFAULT_UPDATE_INTERVAL = 12 * 60 * 60 * 1000;
const MAC = 'aarch64-apple-darwin';
const WINDOWS = 'x86_64-pc-windows-msvc';
const PRODUCT = 'reroll-desktop';
const PROTOCOL = 1;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function resolveUpdateRepo(env = process.env) {
  const repo = env.REROLL_DESKTOP_UPDATE_REPO?.trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(repo) ? repo : DEFAULT_UPDATE_REPO;
}

export function desktopTarget(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return MAC;
  if (platform === 'win32' && arch === 'x64') return WINDOWS;
  throw updateError('UNSUPPORTED_PLATFORM');
}

function jsonBytes(bytes, code) {
  try {
    // Do not silently strip a BOM or replace malformed UTF-8.
    const data = JSON.parse(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes));
    if (record(data)) return data;
  } catch {}
  throw updateError(code);
}

export function installedRelease({packaged, resources = process.resourcesPath,
  source = fileURLToPath(new URL('../../', import.meta.url)), platform, arch}) {
  const target = desktopTarget(platform, arch);
  try {
    const runtime = packaged ? path.join(resources, 'backend-runtime') : source;
    const readEmbedded = (name, limit) => regularBytes(path.join(runtime, name), limit);
    const version = readEmbedded('VERSION', 64).toString('utf8').replace(/\r?\n$/, '');
    const release_sequence = releaseSequence(version);
    if (!release_sequence) throw updateError('INVALID_VERSION');
    if (!packaged) return {version, release_sequence, target, protocol_version: PROTOCOL};
    const local = jsonBytes(readEmbedded('.reroll-desktop-compat.json', 16384), 'INVALID_VERSION');
    if (local.schema_version !== 1 || local.product !== PRODUCT || local.version !== version
        || local.release_sequence !== release_sequence || local.target !== target || local.protocol_version !== PROTOCOL
        || !digest(local.shell_hash) || !digest(local.runtime_compat_hash)
        || ('app_tree_sha256' in local && !digest(local.app_tree_sha256))) throw updateError('INVALID_VERSION');
    return local;
  } catch {
    throw updateError('INVALID_VERSION');
  }
}

// UUIDv5 values for com.reroll.canvas from electron-builder's NsisTarget and MsiTarget.
// MSI need not set InstallLocation. Match its registered mainExecutable component
// to this executable. A copied directory or ambiguous evidence cannot select an installer.
const channelQuery = String.raw`
$ErrorActionPreference = 'Stop'
$guid = 'faf977c3-fcdb-5cb1-9b71-44c908502ca3'
$exe = $env:REROLL_CHANNEL_EXE
foreach ($root in 'HKCU:', 'HKLM:') {
  $key = "$root\Software\$guid"
  $entry = "$root\Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid"
  if ((Test-Path -LiteralPath $key) -and (Test-Path -LiteralPath $entry)) {
    $dir = (Get-ItemProperty -LiteralPath $key).InstallLocation
    $uninstall = (Get-ItemProperty -LiteralPath $entry).UninstallString
    $file = Join-Path $dir 'Uninstall Reroll.exe'
    $quoted = '"' + $file + '"'
    if ((Join-Path $dir 'Reroll.exe') -eq $exe -and (Test-Path -LiteralPath $file -PathType Leaf) -and
        $uninstall -in @("$quoted /currentuser", "$quoted /allusers")) { 'nsis' }
  }
}
$msi = New-Object -ComObject WindowsInstaller.Installer
$products = $msi.GetType().InvokeMember('RelatedProducts','GetProperty',$null,$msi,'{4DE230FB-A001-5C88-A37C-7F2A4D189877}')
foreach ($product in $products) {
  $local = $msi.GetType().InvokeMember('ProductInfo','GetProperty',$null,$msi,@($product,'LocalPackage'))
  $db = $msi.OpenDatabase($local,0)
  $view = $db.OpenView("SELECT ComponentId FROM Component WHERE KeyPath = 'mainExecutable'")
  $view.Execute()
  $row = $view.Fetch()
  $component = $row.GetType().InvokeMember('StringData','GetProperty',$null,$row,1)
  $location = $msi.GetType().InvokeMember('ComponentPath','GetProperty',$null,$msi,@($product,$component))
  if ($location -eq $exe) { 'msi' }
}
`;

export async function installerChannel(target, run = promisify(execFile)) {
  if (target === MAC) return 'dmg';
  if (target !== WINDOWS) throw updateError('UNSUPPORTED_PLATFORM');
  try {
    const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const {stdout} = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', channelQuery], {
      env: {...process.env, REROLL_CHANNEL_EXE: process.execPath}, windowsHide: true, timeout: 10000, maxBuffer: 4096,
    });
    const channel = stdout.trim();
    if (channel === 'nsis' || channel === 'msi') return channel;
  } catch {}
  throw updateError('UNKNOWN_CHANNEL');
}

export function installerCommand(file, channel) {
  if (channel === 'nsis' && file.endsWith('_x64-setup.exe')) return [file, []];
  if (channel === 'msi' && file.endsWith('_x64.msi')) {
    return [path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', file]];
  }
  throw updateError('UNKNOWN_CHANNEL');
}

export function summarizeReleaseNotes(body, maxLength = 320) {
  if (typeof body !== 'string' || !body.trim()) return '';
  const cleaned = body.slice(0, 4096)
    .replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .map(line => line.replace(/^#{1,6}\s+/, '').trim())
    .filter(line => line && !/^<!--.*-->$/.test(line))
    .join('\n');
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function verifySignature(bytes, signature, keys) {
  const envelope = jsonBytes(signature, 'INVALID_SIGNATURE');
  const {schema_version, algorithm, key_id, signature_base64} = envelope;
  if (Object.keys(envelope).length !== 4 || schema_version !== 1 || algorithm !== 'ed25519' || typeof key_id !== 'string'
      || !/^[A-Za-z0-9._-]{1,64}$/.test(key_id) || typeof signature_base64 !== 'string'
      || !/^[a-zA-Z0-9+/]{86}==$/.test(signature_base64)) throw updateError('INVALID_SIGNATURE');
  const pem = Object.hasOwn(keys, key_id) && keys[key_id];
  if (typeof pem !== 'string' || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw updateError('UNKNOWN_KEY');
  try {
    const publicKey = createPublicKey(pem);
    const raw = Buffer.from(signature_base64, 'base64');
    if (publicKey.asymmetricKeyType === 'ed25519' && raw.length === 64 && raw.toString('base64') === signature_base64
        && verify(null, bytes, publicKey, raw)) return;
  } catch {}
  throw updateError('INVALID_SIGNATURE');
}

const count = (value, max, min = 1) => Number.isSafeInteger(value) && value >= min && value <= max;

function validateAsset(asset, name, limit, fields = 3) {
  if (!record(asset) || Object.keys(asset).length !== fields || asset.name !== name
      || !count(asset.size, limit) || !digest(asset.sha256)) throw updateError('INVALID_ASSET');
}

function validateBundles(bundles, version, sequence) {
  // Even an empty file needs more than 100 bytes for the digest, mode, path and size.
  const maxFiles = Math.floor(MAX_APP_TREE_BYTES / 100);
  if (!record(bundles) || Object.keys(bundles).length !== (Object.hasOwn(bundles, 'delta') ? 7 : 6)
      || bundles.format !== 'tar.gz' || !digest(bundles.tree_sha256) || !count(bundles.file_count, maxFiles)
      || !count(bundles.unpacked_bytes, MAX_UNPACKED_APP_BYTES)) throw updateError('INVALID_MANIFEST');
  validateAsset(bundles.tree, `Reroll_${version}_app-tree.json`, MAX_APP_TREE_BYTES);
  validateAsset(bundles.full, `Reroll_${version}_app-bundle.tar.gz`, MAX_APP_BUNDLE_BYTES);
  const {delta} = bundles;
  if (delta == null) return;
  const base = releaseSequence(delta.base_version);
  if (!base || base >= sequence || delta.base_release_sequence !== base || !digest(delta.base_tree_sha256)
      || !count(delta.changed_count, bundles.file_count, 0) || !count(delta.deleted_count, maxFiles, 0)) {
    throw updateError('INVALID_MANIFEST');
  }
  validateAsset(delta, `Reroll_${delta.base_version}_to_${version}_app-delta.tar.gz`, MAX_APP_BUNDLE_BYTES, 8);
}

function validateManifest(manifest, tag) {
  const {schema_version, product, channel, version, release_sequence, compat, installers, published_at, notes} = manifest;
  const sequence = releaseSequence(version);
  if (schema_version !== 1 || product !== PRODUCT || channel !== 'stable' || !sequence
      || release_sequence !== sequence || tag !== `desktop-v${version}` || tag !== manifest.tag
      || typeof notes !== 'string' || typeof published_at !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(published_at)
      || !Number.isFinite(Date.parse(published_at)) || new Date(published_at).toISOString().slice(0, 19) !== published_at.slice(0, 19)
      || !record(compat) || !count(compat.protocol_min, compat.protocol_max) || !Number.isSafeInteger(compat.protocol_max)
      || !record(installers) || Object.keys(installers).length !== 2) throw updateError('INVALID_MANIFEST');
  if (Object.hasOwn(manifest, 'app_bundles')) validateBundles(manifest.app_bundles, version, sequence);

  const expected = {
    [MAC]: {dmg: `Reroll_${version}_aarch64.dmg`, app_archive: 'Reroll.app.tar.gz'},
    [WINDOWS]: {nsis: `Reroll_${version}_x64-setup.exe`, msi: `Reroll_${version}_x64.msi`},
  };
  for (const [target, formats] of Object.entries(expected)) {
    if (!digest(compat.shell_hash?.[target]) || !digest(compat.runtime_compat_hash?.[target])
        || !record(installers[target]) || Object.keys(installers[target]).length !== 2) throw updateError('INVALID_MANIFEST');
    for (const [format, name] of Object.entries(formats)) {
      validateAsset(installers[target][format], name, MAX_INSTALLER_BYTES);
    }
  }
}

function appAssets(bundles, release, repo, tag) {
  const asset = item => {
    const url = release ? releaseAsset(release, repo, item.name, item.size, true).url
      : `https://github.com/${repo}/releases/download/${tag}/${item.name}`;
    return {...item, url};
  };
  const {tree, full, delta} = bundles;
  // A missing delta is optional. A published delta with wrong metadata is not.
  const present = delta && (!release || release.assets.some(a => a?.name === delta.name));
  return {...bundles, tree: asset(tree), full: asset(full), delta: present ? asset(delta) : null};
}

function localBaseline(runtime, delta) {
  if (!delta || runtime.version !== delta.base_version || runtime.release_sequence !== delta.base_release_sequence) return null;
  const scan = scanDirectoryTree(runtime.projectDir);
  return scan.ok && (!runtime.tree_sha256 || scan.tree_sha256 === runtime.tree_sha256) ? scan.tree_sha256 : null;
}

function signedManifest({bytes, signature, tag}, keys) {
  verifySignature(bytes, signature, keys);
  const manifest = jsonBytes(bytes, 'INVALID_MANIFEST');
  validateManifest(manifest, tag);
  return manifest;
}

function compatibility(current, compat) {
  const shell = current.shell_hash === compat.shell_hash[current.target]
    && compat.protocol_min <= current.protocol_version && current.protocol_version <= compat.protocol_max;
  return {shell, runtime: shell && current.runtime_compat_hash === compat.runtime_compat_hash[current.target]};
}

// Keep the signed bytes beside, never inside, the writable project. A local
// app-tree.json and active pointer alone cannot establish release authenticity.
function proofFile(directory, version) {
  if (!releaseSequence(version) || !lstatSync(directory).isDirectory()) throw updateError('INVALID_VERSION');
  return path.join(directory, `release-${version}.proof`);
}

export function saveReleaseProof(directory, version, {bytes, signature}) {
  writeAtomic(proofFile(directory, version), JSON.stringify({
    bytes: bytes.toString('base64'), signature: signature.toString('base64'),
  }));
}

function regularBytes(file, limit) {
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw updateError('INVALID_FILE');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1
        || opened.size !== info.size) throw updateError('INVALID_FILE');
    const bytes = Buffer.alloc(opened.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw updateError('INVALID_FILE');
      offset += read;
    }
    if (fstatSync(fd).size !== opened.size) throw updateError('INVALID_FILE');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function proofBytes(value, max) {
  if (typeof value !== 'string') throw updateError('INVALID_SIGNATURE');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > max || bytes.toString('base64') !== value) throw updateError('INVALID_SIGNATURE');
  return bytes;
}

export function verifyRuntimeProof(directory, runtime, {current, keys = TRUSTED_UPDATE_PUBLIC_KEYS}) {
  const {version, release_sequence, projectDir} = runtime;
  const saved = jsonBytes(regularBytes(proofFile(directory, version), 360 * 1024), 'INVALID_SIGNATURE');
  const manifest = signedManifest({
    bytes: proofBytes(saved.bytes, 256 * 1024), signature: proofBytes(saved.signature, 4096), tag: 'desktop-v' + version,
  }, keys);
  const bundles = manifest.app_bundles;
  if (!bundles || release_sequence !== manifest.release_sequence || release_sequence <= current.release_sequence
      || !compatibility(current, manifest.compat).runtime) throw updateError('INVALID_VERSION');
  const bytes = regularBytes(path.join(projectDir, 'app-tree.json'), MAX_APP_TREE_BYTES);
  if (bytes.length !== bundles.tree.size || createHash('sha256').update(bytes).digest('hex') !== bundles.tree.sha256) {
    throw updateError('HASH_MISMATCH');
  }
  const tree = parseAndVerifyAppTree(bytes, {version, release_sequence, ...bundles});
  const scanned = scanDirectoryTree(projectDir, tree);
  if (!scanned.ok || scanned.tree_sha256 !== bundles.tree_sha256) throw updateError('HASH_MISMATCH');
}

export function reconcileVerifiedRuntime(overlayStore, directory, context) {
  const boot = overlayStore.reconcileOnBoot();
  let runtime = boot;
  let failedVersion = boot.failedVersion;
  while (runtime.mode === 'overlay') {
    try {
      verifyRuntimeProof(directory, runtime, context);
      break;
    } catch (error) {
      failedVersion ||= runtime.version;
      const {fallback} = overlayStore.rollbackActive(error.code || 'INVALID_SIGNATURE');
      if (!fallback || fallback.release_sequence >= runtime.release_sequence) throw updateError('INVALID_VERSION');
      runtime = fallback;
    }
  }
  return {...runtime, recoveredFromCrash: boot.recoveredFromCrash, failedVersion};
}

export function verifyRelease(proof, {current, channel, pin, keys = TRUSTED_UPDATE_PUBLIC_KEYS, role = 'host',
  runtime, overlayStore, repair = false, repo = DEFAULT_UPDATE_REPO}) {
  const {bytes, tag, release} = proof;
  const baseline = role === 'host' ? runtime ?? overlayStore?.getActiveRuntime?.() ?? current : current;
  if (!current || !releaseSequence(current.version) || current.release_sequence !== releaseSequence(current.version)
      || current.protocol_version !== PROTOCOL || !releaseSequence(baseline?.version)
      || baseline.release_sequence !== releaseSequence(baseline.version)
      || baseline.release_sequence < current.release_sequence) throw updateError('INVALID_VERSION');
  const manifest = signedManifest(proof, keys);
  const {version, release_sequence, installers, app_bundles, compat} = manifest;
  if (release && release.tag_name !== tag) throw updateError('INVALID_RELEASE');
  const bundles = app_bundles && appAssets(app_bundles, release, repo, tag);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (release_sequence < baseline.release_sequence || (pin && release_sequence < releaseSequence(pin.version))) {
    throw updateError('DOWNGRADE');
  }
  if (pin?.version === version && pin.sha256 !== sha256) throw updateError('REPACKAGED');
  const verified = {version, sha256};
  const matches = compatibility(current, compat);
  const latest = {latestVersion: version, verified};
  if (version === baseline.version && current.shell_hash) {
    const tree = baseline.tree_sha256 || baseline.app_tree_sha256;
    if (!matches.shell || (role === 'host' && (!matches.runtime || (tree && bundles && tree !== bundles.tree_sha256)))) {
      throw updateError('REPACKAGED');
    }
  }
  if (!repair && (version === baseline.version || (role !== 'host' && matches.shell))) return {...latest, status: 'up-to-date'};
  if (!repair && overlayStore?.isFailedVersion(version)) return {...latest, status: 'quarantined'};
  const available = {...latest, status: 'available', notes: summarizeReleaseNotes(manifest.notes)};
  if (!repair && role === 'host' && matches.runtime && bundles && overlayStore) {
    const {kind, asset, treeAsset} = overlayStore.selectBundlePlan(bundles, localBaseline(baseline, bundles.delta));
    const {tree_sha256, file_count, unpacked_bytes} = bundles;
    return {...available, kind: 'hot-' + kind, asset, treeAsset, fullAsset: bundles.full,
      meta: {version, release_sequence, tree_sha256, file_count, unpacked_bytes}};
  }
  if (!(current.target === MAC && channel === 'dmg')
      && !(current.target === WINDOWS && ['nsis', 'msi'].includes(channel))) throw updateError('UNKNOWN_CHANNEL');
  const {name, size, sha256: hash} = installers[current.target][channel];
  if (release) releaseAsset(release, repo, name, size, true);
  return {
    ...available, kind: 'cold-installer', repair,
    asset: {name, size, sha256: hash, channel, url: `https://github.com/${repo}/releases/download/${tag}/${name}`},
  };
}

export function initialUpdateState(currentVersion) {
  return {status: 'idle', currentVersion, latestVersion: null, notes: '', errorCode: null, checkedAt: null};
}

// Native menu actions and shell IPC share the same exclusion boundary.
export function updateAllowsAction(action, {transferring, installing}) {
  if (!transferring && !installing) return true;
  if (action === 'cancel_update') return Boolean(transferring && !installing);
  return ['get_desktop_state', 'get_local_lan_ips', 'scan_lan_hosts'].includes(action);
}

function releaseAsset(release, repo, name, max, exact = false) {
  const assets = release.assets.filter(asset => asset?.name === name);
  const url = `https://github.com/${repo}/releases/download/${release.tag_name}/${name}`;
  const size = assets[0]?.size;
  if (assets.length !== 1 || assets[0].browser_download_url !== url || !Number.isSafeInteger(size) || size < 1
      || size > max || (exact && size !== max)) throw updateError('INVALID_ASSET');
  return {url, size};
}

export async function checkForDesktopUpdate({request, current, repo = DEFAULT_UPDATE_REPO, signal, ...options}) {
  const base = {...initialUpdateState(options.role === 'host' ? options.runtime?.version ?? current?.version : current?.version),
    checkedAt: new Date().toISOString()};
  try {
    if (!releaseSequence(current?.version) || current.release_sequence !== releaseSequence(current.version)) {
      throw updateError('INVALID_VERSION');
    }
    const data = await readUpdateBytes(request, `https://api.github.com/repos/${repo}/releases/latest`,
      1024 * 1024, {api: true, signal});
    if (data == null) return {...base, status: 'no-release'};
    const release = jsonBytes(data, 'INVALID_RELEASE');
    if (release.draft || release.prerelease) return {...base, status: 'no-release'};
    const tag = release.tag_name;
    if (typeof tag !== 'string' || !tag.startsWith('desktop-v') || !releaseSequence(tag.slice(9))
        || !Array.isArray(release.assets)) throw updateError('INVALID_RELEASE');
    const get = async (name, limit) => {
      const {url, size} = releaseAsset(release, repo, name, limit);
      const bytes = await readUpdateBytes(request, url, size, {signal});
      if (bytes.length !== size) throw updateError('INVALID_SIZE');
      return bytes;
    };
    const bytes = await get('release-manifest.json', 256 * 1024);
    const signature = await get('release-manifest.json.sig', 4096);
    const proof = {bytes, signature, tag, release: {tag_name: tag, assets: release.assets}};
    const context = {...options, current, repo};
    let result;
    try {
      result = verifyRelease(proof, context);
    } catch (error) {
      // Looking up the Windows install channel is only needed for native updates.
      if (error.code !== 'UNKNOWN_CHANNEL' || options.channel !== undefined) throw error;
      result = verifyRelease(proof, {...context, channel: await installerChannel(current.target)});
    }
    return {...base, ...result, ...(result.asset ? {proof} : {})};
  } catch (error) {
    return {...base, status: 'error', errorCode: error.code || 'NETWORK', retryAt: error.retryAt};
  }
}

export function updateInterval(env = process.env) {
  const interval = Number(env.REROLL_DESKTOP_UPDATE_INTERVAL_MS ?? env.REROLL_DESKTOP_UPDATE_CHECK_INTERVAL_MS);
  return Number.isSafeInteger(interval) && interval > 0 && interval <= MAX_UPDATE_DELAY ? interval : DEFAULT_UPDATE_INTERVAL;
}

export function nextCheck(result, updates, now, interval) {
  const last_check_date = localCheckDate(now);
  if (result.status !== 'error') {
    return {
      last_check_date, next_check_at: now + interval, failure_count: 0,
      ...(result.verified ? {verified_release: result.verified} : {}),
    };
  }
  const failure_count = Math.min(10, (updates.failure_count ?? 0) + 1);
  const backoff = Math.min(interval, 15 * 60 * 1000 * 2 ** (failure_count - 1));
  const limited = result.errorCode === 'RATE_LIMITED'
    ? Math.max(now + 60 * 60 * 1000, Math.ceil(result.retryAt) || 0) : 0;
  return {last_check_date, next_check_at: Math.min(now + MAX_UPDATE_DELAY, Math.max(now + backoff, limited)), failure_count};
}

export function shouldCheckOnStartup(updates, {now = Date.now(), currentVersion = null,
  isFailedVersion = () => false} = {}) {
  const today = localCheckDate(now);
  if (!today) return false;
  const {last_check_date, next_check_at, failure_count, remind_after, dismissed_version, verified_release} = updates || {};
  // Only startup can advance a regular check. Retry deadlines survive midnight.
  if (!failure_count && last_check_date !== today) return true;
  if (!(next_check_at > now && next_check_at <= now + MAX_UPDATE_DELAY)) return true;
  // Prioritize checking again before booting the canvas if an earlier check already
  // discovered a newer release that was neither installed, skipped, nor snoozed.
  const known = verified_release?.version;
  const currentSeq = releaseSequence(currentVersion);
  const knownSeq = releaseSequence(known);
  if (!failure_count && knownSeq && currentSeq && knownSeq > currentSeq
      && known !== dismissed_version && !(remind_after > now) && !isFailedVersion(known)) {
    return true;
  }
  return false;
}

// All entry points share the same promise until the dialog is dismissed. A
// manual check joining a silent check makes its result interactive exactly once.
export function updateScheduler({store, check, prompt, powerMonitor, env = process.env, now = Date.now,
  busy = () => false, timers = globalThis, onError = () => {}, currentVersion = () => null,
  isFailedVersion = () => false}) {
  const interval = updateInterval(env);
  const disabled = env.REROLL_DESKTOP_DISABLE_UPDATE_CHECK === '1';
  let activeUpdateCheck = null;
  let stopped = false;
  let startup;
  let periodic;
  const shouldCheckStartup = () => {
    if (stopped || disabled || busy()) return false;
    return shouldCheckOnStartup(store.value.updates, {
      now: now(), currentVersion: currentVersion(), isFailedVersion,
    });
  };
  const startCheck = (interactive = false, trigger = 'scheduled') => {
    if (stopped || disabled || busy()) {
      const done = Promise.resolve();
      return {checked: Promise.resolve({result: null, willPrompt: false}), finished: done};
    }
    if (activeUpdateCheck) {
      activeUpdateCheck.manual ||= interactive;
      return {checked: activeUpdateCheck.checked, finished: activeUpdateCheck.promise};
    }
    if (!interactive && trigger !== 'role') {
      const time = now();
      const today = localCheckDate(time);
      if (!today) {
        const done = Promise.resolve();
        return {checked: Promise.resolve({result: null, willPrompt: false}), finished: done};
      }
      if (trigger === 'startup') {
        if (!shouldCheckOnStartup(store.value.updates, {
          now: time, currentVersion: currentVersion(), isFailedVersion,
        })) {
          const done = Promise.resolve();
          return {checked: Promise.resolve({result: null, willPrompt: false}), finished: done};
        }
      } else {
        const {next_check_at} = store.value.updates;
        if (next_check_at > time && next_check_at <= time + MAX_UPDATE_DELAY) {
          const done = Promise.resolve();
          return {checked: Promise.resolve({result: null, willPrompt: false}), finished: done};
        }
      }
    }
    const checkedDeferred = Promise.withResolvers();
    let settledCheck = false;
    const resolveChecked = info => {
      if (!settledCheck) {
        settledCheck = true;
        checkedDeferred.resolve(info);
      }
    };
    const task = {manual: interactive, controller: new AbortController(), checked: checkedDeferred.promise};
    const saveResult = (result, time) => {
      const previous = store.value.updates;
      const next = nextCheck(result, previous, time, interval);
      // A silent startup check must not postpone a reminder already promised to the user.
      if (trigger === 'startup' && !task.manual && result.status === 'available' && previous.remind_after > time) {
        next.next_check_at = Math.min(next.next_check_at, previous.remind_after);
      }
      return store.update({updates: next}).updates;
    };
    activeUpdateCheck = task;
    task.promise = Promise.resolve().then(async () => {
      const {signal} = task.controller;
      if (stopped || signal.aborted) {
        resolveChecked({result: null, willPrompt: false});
        return;
      }
      let result;
      try {
        result = await check(signal);
      } catch (error) {
        resolveChecked({result: null, willPrompt: false});
        if (stopped || signal.aborted) return;
        saveResult({status: 'error', errorCode: error?.code, retryAt: error?.retryAt}, now());
        throw error;
      }
      if (stopped || signal.aborted) {
        resolveChecked({result: null, willPrompt: false});
        return;
      }
      const time = now();
      const updates = saveResult(result, time);
      const willPrompt = result.status !== 'quarantined' && (
        task.manual || (result.status === 'available' && result.latestVersion !== updates.dismissed_version
          && !(updates.remind_after > time))
      );
      resolveChecked({result, willPrompt});
      if (willPrompt) {
        const choice = await prompt(result);
        if (stopped || signal.aborted) return;
        if (choice === 'later') {
          const remind_after = now() + interval;
          store.update({updates: {remind_after, next_check_at: remind_after}});
        }
        if (choice === 'skip') store.update({updates: {dismissed_version: result.latestVersion, remind_after: null}});
      }
    }).catch(error => {
      resolveChecked({result: null, willPrompt: false});
      if (!task.controller.signal.aborted) onError(error);
    }).finally(() => {
      resolveChecked({result: null, willPrompt: false});
      if (activeUpdateCheck === task) activeUpdateCheck = null;
    });
    return {checked: task.checked, finished: task.promise};
  };
  const run = (interactive = false, trigger = 'scheduled') => startCheck(interactive, trigger).finished;
  const automatic = () => run(false);
  const startPeriodic = () => {
    if (disabled || stopped || periodic) return;
    periodic = timers.setInterval(automatic, Math.min(interval, 60000));
    periodic.unref?.();
  };
  return {
    run,
    shouldCheckStartup,
    runStartup: () => startCheck(false, 'startup'),
    roleChanged() {
      activeUpdateCheck?.controller.abort();
      activeUpdateCheck = null;
      return run(false, 'role');
    },
    start({runStartup = true} = {}) {
      if (disabled || stopped || startup || (!runStartup && periodic)) return;
      if (!runStartup) {
        startPeriodic();
        powerMonitor.on('resume', automatic);
        return;
      }
      startup = timers.setTimeout(() => {
        if (stopped) return;
        startPeriodic();
        return run(false, 'startup');
      }, 4000);
      startup.unref?.();
      powerMonitor.on('resume', automatic);
    },
    stop() {
      stopped = true;
      activeUpdateCheck?.controller.abort();
      timers.clearTimeout(startup);
      timers.clearInterval(periodic);
      powerMonitor.removeListener('resume', automatic);
    },
  };
}

function failureText(code, t) {
  switch (code) {
    case 'INVALID_VERSION': return t('版本信息损坏，请重新安装 Reroll', 'Version data is missing or damaged. Reinstall Reroll.');
    case 'UNSUPPORTED_PLATFORM': return t('当前系统或架构不支持更新', 'Updates aren’t available for this system.');
    case 'UNKNOWN_CHANNEL': return t('无法识别安装方式，请联系管理员', 'Couldn’t identify the installer. Contact your administrator.');
    case 'RATE_LIMITED': return t('检查过于频繁，请稍后再试', 'Too many requests. Try again later.');
    case 'UNKNOWN_KEY': case 'INVALID_SIGNATURE':
      return t('无法验证更新签名，已停止更新', 'Couldn’t verify the update signature. The update was stopped.');
    case 'HASH_MISMATCH': return t('更新包校验失败，请重新下载', 'Update verification failed. Download it again.');
    case 'HOST_TIMEOUT': return t('等待超时，本次更新已取消', 'The host is still busy. Update canceled.');
    case 'HOST_WORKSPACE_BUSY': return t('工作区正在迁移或切换，请等待完成后重试', 'A workspace move or switch is in progress. Wait for it to finish and try again.');
    case 'HOST_OFFLINE': return t('请先配置主机，再重试', 'Finish host setup and try again.');
    case 'SAVE_PENDING': return t('画布仍忙或尚未保存，请稍后重试', 'The canvas is busy or has unsaved edits. Try again later.');
    case 'HOST_EXIT': case 'HOST_REJECTED': case 'HOST_BUSY':
      return t('主机未确认安全停机，本次更新已取消', 'The host didn’t confirm shutdown. Update canceled.');
    case 'OPEN_FAILED': return t('无法打开安装包', 'Couldn’t open the installer.');
    case 'ENOSPC': return t('磁盘空间不足', 'Not enough disk space.');
    case 'NETWORK': case 'HTTP_STATUS': case 'TIMEOUT': case 'INCOMPLETE':
      return t('连接失败，请检查网络后重试', 'Check your connection and try again.');
    case 'DOWNLOAD_FAILED': return t('下载失败，请重试', 'Download failed. Try again.');
    default: return t('更新验证失败，已停止更新', 'Update verification failed. The update was stopped.');
  }
}

export function blockerText(reasons = [], t) {
  return [...new Set(reasons.map(reason => {
    if (reason === 'generation_runs') return t('生成', 'generation');
    if (/matting/i.test(reason)) return t('抠图', 'matting');
    if (/workspace/i.test(reason)) return t('工作区更改', 'workspace changes');
    if (/stream|write|connection/i.test(reason)) return t('写入', 'writes');
    return t('后台任务', 'background tasks');
  }))].join(t('、', ', '));
}

// Keep signatures, installer paths, URLs and network errors in the main process.
export function publicUpdateState(result, english) {
  const {status, latestVersion, percent, errorCode, blocking_count, blocking_reasons} = result;
  const t = (zh, en) => english ? en : zh;
  const hot = ['hot-delta', 'hot-full'].includes(result.kind);
  const install = result.asset?.channel === 'dmg' ? t('打开安装包', 'Open installer') : t('退出并安装', 'Quit and install');
  const retry = t('重试', 'Retry');
  let message = '';
  let action;
  let button;
  switch (status) {
    case 'disabled': message = t('已停用更新检查', 'Update checks are disabled'); break;
    case 'checking': message = t('正在检查更新…', 'Checking for updates…'); break;
    case 'up-to-date': message = t('已是最新版本', 'You’re up to date'); break;
    case 'no-release': message = t('暂未发布更新', 'No release yet'); break;
    case 'available':
      message = t('发现新版本 ', 'Update available ') + latestVersion;
      action = 'download_update';
      button = result.repair ? t('下载安装包', 'Download installer') : t('下载更新', 'Download update');
      break;
    case 'downloading':
      message = t('正在下载 ', 'Downloading ') + percent + '%';
      action = 'cancel_update';
      button = t('取消下载', 'Cancel download');
      break;
    case 'verifying': message = hot ? t('正在验证更新…', 'Verifying update…') : t('正在验证安装包…', 'Verifying installer…'); break;
    case 'saving': message = t('正在通知成员保存…', 'Asking members to save…'); break;
    case 'trial': message = t('正在检查新版主机…', 'Checking the updated host…'); break;
    case 'rolling-back': message = t('正在恢复上一版本…', 'Restoring the previous version…'); break;
    case 'updated': message = t('已更新至 ', 'Updated to ') + result.currentVersion; break;
    case 'rolled-back': message = t('更新失败，已回滚至 ', 'Update failed. Restored ') + result.currentVersion; break;
    case 'quarantined': message = t('已跳过启动失败的版本', 'Skipped a version that failed to start.'); break;
    case 'repair-required':
      message = t('主机未能恢复，请重新安装 Reroll', 'Couldn’t restore the host. Reinstall Reroll.');
      action = 'repair_host';
      button = t('修复主机', 'Repair host');
      break;
    case 'ready':
      message = (hot ? t('更新已就绪 ', 'Update ready ') : t('安装包已就绪 ', 'Installer ready ')) + latestVersion;
      action = 'install_update';
      button = hot ? t('更新并重启主机', 'Update and restart host') : install;
      break;
    case 'waiting-host':
      message = blocking_count
        ? t(`正在等待 ${blocking_count} 项任务`, `Waiting for ${blocking_count} active task${blocking_count === 1 ? '' : 's'}`)
        : t('正在等待主机安全停机…', 'Waiting for the host to shut down…');
      break;
    case 'cancelled':
      message = t('已取消下载', 'Download canceled');
      action = 'download_update';
      button = retry;
      break;
    case 'install-failed':
    case 'download-failed':
      action = status === 'install-failed' ? 'install_update' : 'download_update';
      button = retry;
      message = failureText(errorCode, t);
      break;
    case 'error': message = failureText(errorCode, t); break;
  }
  if (status === 'install-failed' && blocking_count) message += t(`，仍有 ${blocking_count} 项任务`, ` · ${blocking_count} active`);
  const reasons = blockerText(blocking_reasons, t);
  if (reasons) message += ` (${reasons})`;
  const busy = ['checking', 'downloading', 'verifying', 'saving', 'waiting-host', 'trial', 'rolling-back', 'disabled'].includes(status);
  const failed = Boolean(errorCode) || ['rolled-back', 'repair-required'].includes(status);
  return {status, latestVersion, percent, message, action, button, busy, failed};
}
