import {execFile} from 'node:child_process';
import {createHash, createPublicKey, verify} from 'node:crypto';
import {lstatSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {releaseSequence} from './config.mjs';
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
    const readEmbedded = (name, limit) => {
      const file = path.join(runtime, name);
      const info = lstatSync(file);
      if (!info.isFile() || info.size > limit) throw updateError('INVALID_VERSION');
      return readFileSync(file);
    };
    const version = readEmbedded('VERSION', 64).toString('utf8').replace(/\r?\n$/, '');
    const release_sequence = releaseSequence(version);
    if (!release_sequence) throw updateError('INVALID_VERSION');
    if (!packaged) return {version, release_sequence, target, protocol_version: PROTOCOL};
    const local = jsonBytes(readEmbedded('.reroll-desktop-compat.json', 16384), 'INVALID_VERSION');
    if (local.schema_version !== 1 || local.product !== PRODUCT || local.version !== version
        || local.release_sequence !== release_sequence || local.target !== target || local.protocol_version !== PROTOCOL
        || !digest(local.shell_hash) || !digest(local.runtime_compat_hash)) throw updateError('INVALID_VERSION');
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

function validateManifest(manifest, tag, current) {
  const {schema_version, product, channel, version, release_sequence, compat, installers, published_at, notes} = manifest;
  const sequence = releaseSequence(version);
  if (schema_version !== 1 || product !== PRODUCT || channel !== 'stable' || !sequence
      || release_sequence !== sequence || tag !== `desktop-v${version}` || tag !== manifest.tag
      || typeof notes !== 'string' || typeof published_at !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(published_at)
      || !Number.isFinite(Date.parse(published_at)) || new Date(published_at).toISOString().slice(0, 19) !== published_at.slice(0, 19)
      || !record(compat) || compat.protocol_min !== PROTOCOL || compat.protocol_max !== PROTOCOL
      || !record(installers) || Object.keys(installers).length !== 2) throw updateError('INVALID_MANIFEST');

  const expected = {
    [MAC]: {dmg: `Reroll_${version}_aarch64.dmg`, app_archive: 'Reroll.app.tar.gz'},
    [WINDOWS]: {nsis: `Reroll_${version}_x64-setup.exe`, msi: `Reroll_${version}_x64.msi`},
  };
  for (const [target, formats] of Object.entries(expected)) {
    if (!digest(compat.shell_hash?.[target]) || !digest(compat.runtime_compat_hash?.[target])
        || !record(installers[target]) || Object.keys(installers[target]).length !== 2) throw updateError('INVALID_MANIFEST');
    for (const [format, name] of Object.entries(formats)) {
      const asset = installers[target][format];
      if (!record(asset) || Object.keys(asset).length !== 3 || asset.name !== name || !Number.isSafeInteger(asset.size) || asset.size <= 0
          || asset.size > MAX_INSTALLER_BYTES || !digest(asset.sha256)) throw updateError('INVALID_ASSET');
    }
  }
  if (sequence < current.release_sequence) throw updateError('DOWNGRADE');
  // A newer full installer may legitimately change either fingerprint.
  if (sequence === current.release_sequence && current.shell_hash
      && (compat.shell_hash[current.target] !== current.shell_hash
        || compat.runtime_compat_hash[current.target] !== current.runtime_compat_hash)) throw updateError('REPACKAGED');
}

export function verifyRelease({bytes, signature, tag}, {current, channel, pin, keys = TRUSTED_UPDATE_PUBLIC_KEYS,
  repo = DEFAULT_UPDATE_REPO}) {
  if (!current || !releaseSequence(current.version) || current.release_sequence !== releaseSequence(current.version)
      || current.protocol_version !== PROTOCOL) throw updateError('INVALID_VERSION');
  verifySignature(bytes, signature, keys);
  const manifest = jsonBytes(bytes, 'INVALID_MANIFEST');
  validateManifest(manifest, tag, current);
  const {version, release_sequence, installers} = manifest;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (pin && release_sequence < releaseSequence(pin.version)) throw updateError('DOWNGRADE');
  if (pin?.version === version && pin.sha256 !== sha256) throw updateError('REPACKAGED');
  const verified = {version, sha256};
  if (version === current.version) return {status: 'up-to-date', latestVersion: version, verified};
  if (!(current.target === MAC && channel === 'dmg')
      && !(current.target === WINDOWS && ['nsis', 'msi'].includes(channel))) throw updateError('UNKNOWN_CHANNEL');
  const {name, size, sha256: hash} = installers[current.target][channel];
  return {
    status: 'available', latestVersion: version, notes: summarizeReleaseNotes(manifest.notes), verified,
    asset: {name, size, sha256: hash, channel, url: `https://github.com/${repo}/releases/download/${tag}/${name}`},
  };
}

export function initialUpdateState(currentVersion) {
  return {status: 'idle', currentVersion, latestVersion: null, notes: '', errorCode: null, checkedAt: null};
}

function releaseAsset(release, repo, name, max, exact = false) {
  const assets = release.assets.filter(asset => asset?.name === name);
  const url = `https://github.com/${repo}/releases/download/${release.tag_name}/${name}`;
  const size = assets[0]?.size;
  if (assets.length !== 1 || assets[0].browser_download_url !== url || !Number.isSafeInteger(size) || size < 1
      || size > max || (exact && size !== max)) throw updateError('INVALID_ASSET');
  return {url, size};
}

export async function checkForDesktopUpdate({request, current, channel, repo = DEFAULT_UPDATE_REPO, keys, pin, signal}) {
  const base = {...initialUpdateState(current?.version), checkedAt: new Date().toISOString()};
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
    const proof = {bytes, signature, tag};
    const result = verifyRelease(proof, {current, repo, keys, channel, pin});
    if (result.asset) {
      releaseAsset(release, repo, result.asset.name, result.asset.size, true);
      return {...base, ...result, proof};
    }
    return {...base, ...result};
  } catch (error) {
    return {...base, status: 'error', errorCode: error.code || 'NETWORK', retryAt: error.retryAt};
  }
}

export function updateInterval(env = process.env) {
  const interval = Number(env.REROLL_DESKTOP_UPDATE_INTERVAL_MS ?? env.REROLL_DESKTOP_UPDATE_CHECK_INTERVAL_MS);
  return Number.isSafeInteger(interval) && interval > 0 && interval <= 7 * 86400000 ? interval : DEFAULT_UPDATE_INTERVAL;
}

export function nextCheck(result, updates, now, interval) {
  if (result.status !== 'error') {
    return {
      next_check_at: now + interval, failure_count: 0,
      ...(result.verified ? {verified_release: result.verified} : {}),
    };
  }
  const failure_count = Math.min(10, updates.failure_count + 1);
  const backoff = Math.min(interval, 15 * 60 * 1000 * 2 ** (failure_count - 1));
  const limited = result.errorCode === 'RATE_LIMITED'
    ? Math.max(now + 60 * 60 * 1000, result.retryAt || 0) : 0;
  return {next_check_at: Math.min(now + 7 * 86400000, Math.max(now + backoff, limited)), failure_count};
}

// All entry points share the same promise until the dialog is dismissed. A
// manual check joining a silent check makes its result interactive exactly once.
export function updateScheduler({store, check, prompt, powerMonitor, env = process.env, now = Date.now,
  busy = () => false, timers = globalThis, onError = () => {}}) {
  const interval = updateInterval(env);
  const disabled = env.REROLL_DESKTOP_DISABLE_UPDATE_CHECK === '1';
  let activeUpdateCheck = null;
  let stopped = false;
  let startup;
  let periodic;
  const run = (interactive = false) => {
    if (stopped || disabled || busy()) return Promise.resolve();
    if (activeUpdateCheck) {
      activeUpdateCheck.manual ||= interactive;
      return activeUpdateCheck.promise;
    }
    if (!interactive && store.value.updates.next_check_at > now()) return Promise.resolve();
    const task = {manual: interactive, controller: new AbortController()};
    activeUpdateCheck = task;
    task.promise = Promise.resolve().then(async () => {
      if (stopped) return;
      const result = await check(task.controller.signal);
      if (stopped) return;
      const time = now();
      const {updates} = store.update({updates: nextCheck(result, store.value.updates, time, interval)});
      if (task.manual || (result.status === 'available' && result.latestVersion !== updates.dismissed_version
          && !(updates.remind_after > time))) {
        const choice = await prompt(result);
        if (stopped) return;
        if (choice === 'later') {
          const remind_after = now() + interval;
          store.update({updates: {remind_after, next_check_at: remind_after}});
        }
        if (choice === 'skip') store.update({updates: {dismissed_version: result.latestVersion, remind_after: null}});
      }
    }).catch(onError).finally(() => { activeUpdateCheck = null; });
    return task.promise;
  };
  const automatic = () => run(false);
  return {
    run,
    start() {
      if (disabled || stopped || startup) return;
      startup = timers.setTimeout(() => {
        periodic = timers.setInterval(automatic, Math.min(interval, 60000));
        periodic.unref?.();
        return automatic();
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
    case 'HASH_MISMATCH': return t('安装包校验失败，请重新下载', 'The installer failed verification. Download it again.');
    case 'HOST_TIMEOUT': return t('主机仍有任务，本次安装已取消', 'The host is still busy. Installation was canceled.');
    case 'HOST_EXIT': case 'HOST_REJECTED': case 'HOST_BUSY':
      return t('主机未确认安全停机，本次安装已取消', 'The host didn’t confirm shutdown. Installation was canceled.');
    case 'OPEN_FAILED': return t('无法打开安装包', 'Couldn’t open the installer.');
    case 'ENOSPC': return t('磁盘空间不足', 'Not enough disk space.');
    case 'NETWORK': case 'HTTP_STATUS': case 'TIMEOUT': case 'INCOMPLETE':
      return t('连接失败，请检查网络后重试', 'Check your connection and try again.');
    case 'DOWNLOAD_FAILED': return t('下载失败，请重试', 'Download failed. Try again.');
    default: return t('更新验证失败，已停止更新', 'Update verification failed. The update was stopped.');
  }
}

function blockerText(reasons = [], t) {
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
      button = t('下载更新', 'Download update');
      break;
    case 'downloading':
      message = t('正在下载 ', 'Downloading ') + percent + '%';
      action = 'cancel_update';
      button = t('取消下载', 'Cancel download');
      break;
    case 'verifying': message = t('正在验证安装包…', 'Verifying installer…'); break;
    case 'ready':
      message = t('安装包已就绪 ', 'Installer ready ') + latestVersion;
      action = 'install_update';
      button = install;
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
  const reasons = blockerText(blocking_reasons, t);
  if (reasons) message += ` (${reasons})`;
  const busy = ['checking', 'downloading', 'verifying', 'waiting-host', 'disabled'].includes(status);
  return {status, latestVersion, percent, message, action, button, busy, failed: Boolean(errorCode)};
}
