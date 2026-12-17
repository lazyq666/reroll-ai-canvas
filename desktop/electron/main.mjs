import {app, BaseWindow, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, protocol, session, Tray, WebContentsView} from 'electron';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir, hostname} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {AppOverlayStore, parseAndVerifyAppTree} from './app-overlay.mjs';
import {installCanvasClipboard} from './canvas-clipboard.mjs';
import {DesktopConfigStore, desktopDataDirectory, isLabel, isTeamId} from './config.mjs';
import {LanDiscovery} from './discovery.mjs';
import {hostOrigin} from './health.mjs';
import {HostManager} from './host-manager.mjs';
import {checkpointCanvas, MemberConnection, MEMBER_HEALTH_INTERVAL, updateHostName} from './member-connection.mjs';
import {lanInterfaces} from './network.mjs';
import {SHELL_URL, allowedShellSender, denyPermissions, guardCanvas, guardShell, rendererPreferences} from './security.mjs';
import {downloadAppBundle, downloadInstaller, updateError, updateTransport, verifyInstaller} from './update-downloader.mjs';
import {trustedUpdateKeys} from './update-keys.mjs';
import {
  blockerText, checkForDesktopUpdate, initialUpdateState, installedRelease, installerChannel, installerCommand,
  publicUpdateState, reconcileVerifiedRuntime, resolveUpdateRepo, saveReleaseProof, updateAllowsAction, updateScheduler,
  verifyRelease, verifyRuntimeProof,
} from './updates.mjs';

const assets = fileURLToPath(new URL('../ui', import.meta.url));
const icon = fileURLToPath(new URL('../icons/32x32.png', import.meta.url));
const trayIconPath = fileURLToPath(new URL('../icons/trayTemplate.png', import.meta.url));
const windowIcon = process.platform === 'win32' ? {icon} : {};
const shellPreload = fileURLToPath(new URL('./preload-shell.cjs', import.meta.url));
const canvasPreload = fileURLToPath(new URL('./preload-canvas.cjs', import.meta.url));
const readInstalled = () => installedRelease({packaged: app.isPackaged});
const directory = desktopDataDirectory();
const resources = new Map([
  ['/index.html', 'text/html'], ['/style.css', 'text/css'], ['/shell.js', 'text/javascript'],
  ['/wordmark.svg', 'image/svg+xml'], ['/wordmark-dark.svg', 'image/svg+xml'],
]);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

protocol.registerSchemesAsPrivileged([{scheme: 'reroll', privileges: {standard: true, secure: true}}]);
app.setName('Reroll');
const dataPaths = {
  userData: 'chromium-profile', sessionData: 'chromium-session', logs: 'electron-logs',
};
if (process.env.REROLL_DESKTOP_DATA_DIR?.trim()) {
  Object.assign(dataPaths, {
    appData: 'app-data', cache: 'cache', crashDumps: 'crash-dumps', downloads: 'downloads', temp: 'tmp',
  });
}
for (const [name, subdirectory] of Object.entries(dataPaths)) {
  const target = path.join(directory, subdirectory);
  mkdirSync(target, {recursive: true, mode: 0o700});
  app.setPath(name, target);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(launch).catch(error => {
    console.error('Reroll desktop startup failed', error);
    app.exit(1);
  });
}

function keySubset(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

async function serveShell(request) {
  const url = new URL(request.url);
  const type = resources.get(url.pathname);
  if (request.method !== 'GET' || url.hostname !== 'shell' || url.port || url.search || !type) {
    return new Response(null, {status: 404});
  }
  const body = await readFile(path.join(assets, url.pathname.slice(1)));
  return new Response(body, {
    headers: {'Content-Type': type + '; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff'},
  });
}

async function launch() {
  const store = new DesktopConfigStore(directory);
  const shellSession = session.fromPartition('reroll-shell');
  shellSession.protocol.handle('reroll', serveShell);
  denyPermissions(shellSession);
  const discovery = new LanDiscovery();
  const canvasSessions = new Map();
  const popups = new Set();
  const updateSession = session.fromPartition('reroll-updates', {cache: false});
  denyPermissions(updateSession);
  const repo = resolveUpdateRepo();
  const request = updateTransport(net, updateSession, repo);
  const keys = trustedUpdateKeys(app.isPackaged);
  const updatesDir = path.join(directory, 'updates');
  let bundled;
  let runtime;
  let overlayStore;
  let repairRequired = false;
  let fullVersion = null;
  let versionError;
  try {
    bundled = readInstalled();
    if (app.isPackaged) {
      overlayStore = new AppOverlayStore({
        dataDir: directory, bundledDir: path.join(process.resourcesPath, 'backend-runtime'), bundledCompat: bundled,
      });
      runtime = reconcileVerifiedRuntime(overlayStore, updatesDir, {current: bundled, keys});
      repairRequired = Boolean(runtime.repairRequired);
    }
  } catch (error) {
    if (bundled) repairRequired = true;
    else versionError = error.code;
  }
  function versionState() {
    const hosting = config().role === 'host';
    fullVersion = (hosting && runtime?.version) || bundled?.version || null;
    app.setAboutPanelOptions({applicationVersion: fullVersion || '—', version: ''});
    const initial = initialUpdateState(fullVersion);
    if (versionError) return {...initial, status: 'error', errorCode: versionError};
    if (hosting && repairRequired) return {...initial, status: 'repair-required'};
    if (hosting && runtime?.failedVersion) return {...initial, status: 'rolled-back'};
    if (process.env.REROLL_DESKTOP_DISABLE_UPDATE_CHECK === '1') initial.status = 'disabled';
    return initial;
  }
  let updateState = versionState();
  let transfer = null;
  let installing = false;
  let window, shellView, canvas, tray;
  let shellLoaded = Promise.resolve();
  let menuKey = '';
  let surface = null;
  let startupChecking = false;
  let startupSkip = null;
  let hostWanted = false;
  let quitting = false;
  let quitReady = false;
  let switchingRole = false;
  let selectedFolder = null;
  let layoutRevision = 0;
  let commands = Promise.resolve();
  const updateLocked = () => installing || Boolean(transfer);
  const canRun = action => !quitting && updateAllowsAction(action, {transferring: Boolean(transfer), installing});
  const hostInMaintenance = () => ['draining', 'trial', 'rolling-back'].includes(host.state.phase);
  const hostChanging = () => !['running', 'stopped', 'failed'].includes(host.state.phase);

  function verifyRuntime(candidate) {
    if (candidate?.mode === 'overlay') verifyRuntimeProof(updatesDir, candidate, {current: bundled, keys});
  }

  const host = new HostManager({
    stateDir: store.hostState,
    packaged: app.isPackaged,
    projectDir: runtime?.projectDir,
    verifyActive: () => verifyRuntime(runtime),
    change: state => {
      updateAnnouncement(state).catch(() => {});
      repaint();
    },
  });
  const member = new MemberConnection({
    candidates: teamId => discovery.endpoints(teamId),
    save: binding => store.update({member: binding}),
    prepareUpdate: () => {
      savePages().then(saved => {
        if (!saved && !quitting && config().role === 'member') return showSaveWarning(false);
      }).catch(() => {});
    },
    change: () => repaint(),
  });

  async function updateAnnouncement(state, preparing = false) {
    const running = state.phase === 'running' && state.host;
    if (!running) {
      await discovery.advertise(null);
      return;
    }
    const {team_id, team_name, app_version} = running.status;
    await discovery.start();
    if (host.state.host !== running || store.value.role !== 'host') return;
    const machine = hostname().split('.')[0];
    const name = isLabel(machine) ? machine : 'Reroll';
    await discovery.advertise({
      team_id, team_name, app_version, port: running.port,
      host_name: preparing ? updateHostName(name) : name,
    });
  }

  function config() { return store.value; }

  function hostAddress() {
    const port = host.state.host?.port;
    const ip = lanInterfaces()[0]?.ip;
    return port && ip ? `http://${ip}:${port}/` : null;
  }

  function getScreen() {
    if (surface) return surface;
    if (startupChecking) return 'startup-check';
    const role = config().role;
    if (role === 'host') {
      if (hostWanted && (host.state.host || (canvas && host.state.phase === 'starting'))) return 'canvas';
      return 'host';
    }
    if (role === 'member') {
      return {connected: 'canvas', connecting: 'connecting', waiting: 'waiting', idle: 'teams'}[member.state.phase];
    }
    return 'roles';
  }

  function snapshot() {
    const current = config();
    const screen = getScreen();
    const state = host.state;
    return {
      config: current, screen, version: fullVersion || '—', error: current.role === 'host' ? state.error : null,
      bundledVersion: bundled?.version, runtimeVersion: runtime?.version,
      connectedVersion: member.state.endpoint?.app_version,
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      host: {phase: state.phase, host: state.host ? {port: state.host.port} : null},
      discovery: discovery.advertising,
      update: {...publicUpdateState(updateState, current.language === 'en'), installing, locked: updateLocked()},
    };
  }

  function disposeCanvas() {
    for (const popup of popups) popup.destroy();
    popups.clear();
    if (!canvas) return;
    if (window && !window.isDestroyed()) window.contentView.removeChildView(canvas.view);
    if (!canvas.view.webContents.isDestroyed()) canvas.view.webContents.close({waitForBeforeUnload: false});
    canvas = null;
  }

  function bounds() {
    if (!window || !shellView) return;
    const {width, height} = window.getContentBounds();
    const showCanvas = getScreen() === 'canvas' && Boolean(canvas);
    shellView.setVisible(!showCanvas);
    shellView.setBounds({x: 0, y: 0, width, height});
    if (canvas) {
      canvas.view.setVisible(showCanvas);
      canvas.view.setBounds({x: 0, y: 0, width, height});
    }
  }

  function repaint() {
    bounds();
    updateNativeMenus();
    const revision = ++layoutRevision;
    refreshCanvas(revision).catch(() => {});
  }

  async function canvasSession(key) {
    if (!canvasSessions.has(key)) {
      const partition = session.fromPartition('persist:reroll-canvas-' + key);
      denyPermissions(partition);
      canvasSessions.set(key, partition.setProxy({mode: 'direct'}).then(() => partition));
    }
    return canvasSessions.get(key);
  }

  function openPopup(url, origin, preferences, owner) {
    if (quitting || installing || canvas?.view.webContents !== owner) return;
    const popup = new BrowserWindow({
      width: 1000, height: 740, title: 'Reroll', show: false, webPreferences: preferences, ...windowIcon,
    });
    popups.add(popup);
    popup.on('closed', () => popups.delete(popup));
    guardCanvas(popup.webContents, origin);
    popup.once('ready-to-show', () => popup.show());
    popup.loadURL(url).catch(() => popup.isDestroyed() || popup.destroy());
  }

  async function savePages() {
    if (!canvas) return true;
    const current = canvas;
    const pages = [current.view.webContents, ...[...popups].map(popup => popup.webContents)];
    const timeout = new AbortController();
    try {
      const results = await Promise.race([
        Promise.all(pages.map(page => page.executeJavaScript(`(${checkpointCanvas.toString()})()`))),
        delay(6500, null, {signal: timeout.signal}),
      ]);
      return canvas === current && pages.length === popups.size + 1 && Boolean(results?.every(saved => saved === true));
    } catch {
      return false;
    } finally {
      timeout.abort();
    }
  }

  function showSaveWarning(retry) {
    const english = config().language === 'en';
    return updateDialog({
      title: 'Reroll', type: 'warning',
      message: english ? 'Save your edits before refreshing' : '请先保存编辑，再刷新画布',
      detail: retry ? (english ? 'The host has updated. Use Refresh canvas in the Reroll menu when you’re ready.'
        : '主机已更新。保存后，可在 Reroll 菜单中选择「刷新画布」。')
        : (english ? 'The host is preparing to restart.' : '主机即将重启。'),
      buttons: [english ? 'Keep editing' : '继续编辑'],
    });
  }

  async function refreshCanvas(revision) {
    if (!window || quitting) return;
    const screen = getScreen();
    if (screen !== 'canvas') {
      // A temporary outage must not destroy the member's document or unsynced edits.
      if (canvas && (config().role !== canvas.role || screen === 'teams'
          || (canvas.role === 'host' && host.state.phase === 'failed' && !installing))) {
        disposeCanvas();
      }
      bounds();
      return;
    }
    const {role, host: hostSettings} = config();
    const local = role === 'host' ? host.state.host : null;
    const endpoint = role === 'host' ? local?.status : member.state.endpoint;
    if (!endpoint) return;
    const base = hostOrigin(endpoint.baseUrl, {loopback: role === 'host'});
    const profile = `${role}-${endpoint.team_id}-${endpoint.installation_id}`;
    const generation = local?.pid ?? endpoint.app_version;
    const sameOrigin = canvas?.profile === profile && canvas.origin === base.origin;
    if (sameOrigin && canvas.generation === generation) return;
    const versionChanged = canvas?.appVersion && canvas.appVersion !== endpoint.app_version;
    if (canvas?.generation && role === 'member' && (versionChanged || !sameOrigin)) {
      const current = canvas;
      if (current.deferred === generation) return;
      current.saving ??= savePages().finally(() => { current.saving = null; });
      const saved = await current.saving;
      if (revision !== layoutRevision || current !== canvas || quitting) return;
      if (!saved) {
        current.deferred = generation;
        updateNativeMenus();
        await showSaveWarning(true);
        return;
      }
    }
    const partition = await canvasSession(profile);
    if (revision !== layoutRevision || !window) return;

    if (!canvas || canvas.profile !== profile || canvas.origin !== base.origin) {
      disposeCanvas();
      const view = new WebContentsView({webPreferences: rendererPreferences(partition, canvasPreload)});
      const contents = view.webContents;
      guardCanvas(contents, base.origin, url => openPopup(url, base.origin, rendererPreferences(partition), contents));
      installCanvasClipboard(contents, base.origin, {
        isCurrent: () => {
          const active = role === 'host' ? host.state.host?.status : member.state.endpoint;
          return !quitting && !switchingRole && canvas?.view === view && getScreen() === 'canvas'
            && window?.isFocused() && active?.baseUrl === base.href
            && active.team_id === endpoint.team_id && active.installation_id === endpoint.installation_id;
        },
        nativeImage,
        writeReference: text => clipboard.writeText(text),
        writePng: bytes => clipboard.write([new ClipboardItem({'image/png': new Blob([bytes], {type: 'image/png'})})]),
      });
      canvas = {view, profile, role, origin: base.origin, generation: null};
      window.contentView.addChildView(view, 0);
    }
    const current = canvas;
    const contents = current.view.webContents;
    if (current.deliverSelection) {
      contents.removeListener('dom-ready', current.deliverSelection);
      current.deliverSelection = null;
    }
    current.generation = generation;
    current.appVersion = endpoint.app_version;
    current.deferred = null;
    bounds();
    if (sameOrigin && (versionChanged || current.savedForUpdate)) {
      current.savedForUpdate = false;
      contents.reloadIgnoringCache();
      for (const popup of popups) popup.webContents.reloadIgnoringCache();
      updateNativeMenus();
      return;
    }

    let selection;
    if (local && hostSettings.workspace_dir && endpoint.stage === 'setup_required') {
      selection = await host.inspectWorkspace(local, hostSettings.workspace_dir).catch(() => null);
    }
    if (current !== canvas || (role === 'host' && host.state.host !== local) || quitting) return;
    const start = new URL(selection ? '/setup' : '/', base);
    if (selection) {
      start.hash = 'desktop-workspace';
      const url = JSON.stringify(start.href);
      const detail = JSON.stringify(selection);
      // This transfers data to the one loopback setup document without exposing shell commands.
      current.deliverSelection = () => {
        if (quitting || current !== canvas || host.state.host !== local || contents.getURL() !== start.href) return;
        contents.executeJavaScript(`if (window === window.top && location.href === ${url}) {
          const selection = ${detail};
          Object.defineProperty(window, '__REROLL_WORKSPACE_SELECTION__', {value: selection, configurable: true});
          window.dispatchEvent(new CustomEvent('reroll:workspace-selection', {detail: selection}));
        }`).catch(() => {});
      };
      contents.on('dom-ready', current.deliverSelection);
    }
    try {
      await contents.loadURL(start.href);
    } catch (error) {
      // Setup and sign-in can replace the initial navigation as soon as their UI is ready.
      const cancelled = error.code === 'ERR_ABORTED' || error.errno === -3 || error.code === -3;
      if (current === canvas && !contents.isDestroyed() && !cancelled) {
        current.generation = null;
        if (role === 'member') member.follow(config().member);
      }
    }
  }

  function openWindow() {
    if (window) return;
    window = new BaseWindow({
      title: 'Reroll', width: 1280, height: 860, minWidth: 760, minHeight: 540, show: false,
      ...windowIcon,
    });
    shellView = new WebContentsView({webPreferences: rendererPreferences(shellSession, shellPreload)});
    const contents = shellView.webContents;
    guardShell(contents);
    window.contentView.addChildView(shellView);
    window.on('resize', bounds);
    window.on('close', event => {
      if (!quitting && (switchingRole || !canRun('quit'))) {
        event.preventDefault();
        return;
      }
      if (!quitting && config().role === 'host' && config().host.minimize_to_tray) {
        event.preventDefault();
        window.hide();
      }
    });
    window.on('closed', () => {
      disposeCanvas();
      if (!contents.isDestroyed()) contents.close({waitForBeforeUnload: false});
      window = shellView = null;
      if (!quitting) app.quit();
    });
    bounds();
    shellLoaded = contents.loadURL(SHELL_URL).then(() => window?.show()).catch(error => {
      if (!quitting) console.error('Could not load Reroll desktop settings', error.code);
    });
    repaint();
  }

  function reveal() {
    if (quitting) return;
    if (!window) openWindow();
    else {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  }

  function showSettings() {
    surface = 'settings';
    reveal();
    repaint();
  }

  function copyAddress() {
    const address = config().role === 'host' ? hostAddress() : null;
    if (!address) return false;
    clipboard.writeText(address);
    return true;
  }

  const checks = updateScheduler({
    store, powerMonitor, check: checkUpdate, prompt: showUpdateDialog,
    currentVersion: () => fullVersion,
    isFailedVersion: version => Boolean(config().role === 'host' && overlayStore?.isFailedVersion(version)),
    busy: () => quitting || switchingRole || updateLocked() || (repairRequired && config().role === 'host'),
    onError: () => setUpdate({...initialUpdateState(fullVersion), status: 'error', errorCode: 'CHECK_FAILED'}),
  });

  function setUpdate(result) {
    if (quitting) return;
    if (result.errorCode && result.errorCode !== updateState.errorCode) {
      // Do not log paths, response bodies or signed CDN URLs.
      console.warn('Reroll update', /^[A-Z_]{1,40}$/.test(result.errorCode) ? result.errorCode : 'FAILED');
    }
    updateState = result;
    updateNativeMenus();
  }

  function updateDialog(options) {
    const parent = window && !window.isDestroyed() && window.isVisible() ? window : undefined;
    const dialogOptions = {noLink: true, defaultId: 0, ...options};
    return parent ? dialog.showMessageBox(parent, dialogOptions) : dialog.showMessageBox(dialogOptions);
  }

  function releaseContext(repair = false) {
    const current = readInstalled();
    if (current.version !== bundled?.version || current.shell_hash !== bundled.shell_hash
        || current.runtime_compat_hash !== bundled.runtime_compat_hash) throw updateError('INVALID_VERSION');
    return {current, repo, keys, repair, overlayStore, runtime: runtime?.version ? runtime : current,
      role: config().role, pin: config().updates.verified_release};
  }

  async function checkUpdate(signal) {
    const base = initialUpdateState(fullVersion);
    setUpdate({...base, status: 'checking'});
    let result;
    try {
      result = await checkForDesktopUpdate({request, ...releaseContext(), signal});
    } catch (error) {
      result = {...base, status: 'error', errorCode: error.code};
    }
    if (!signal.aborted) setUpdate(result);
    return result;
  }

  async function showUpdateDialog(result) {
    if (quitting || switchingRole || result !== updateState) return;
    const english = config().language === 'en';
    const info = publicUpdateState(result, english);
    const title = english ? 'Check for updates' : '检查更新';
    if (result.status !== 'available') {
      await updateDialog({
        title, type: info.failed ? 'warning' : 'info', message: info.message,
        buttons: [english ? 'OK' : '好'],
      });
      return;
    }
    const heldSurface = !canvas && surface === null;
    if (heldSurface) {
      surface = 'settings';
      repaint();
    }
    const size = result.asset.size + (result.treeAsset?.size || 0);
    const {response} = await updateDialog({
      title, type: 'info', message: info.message,
      detail: [`Reroll ${fullVersion} → ${result.latestVersion}  ·  ${(size / 1024 ** 2).toFixed(1)} MB`,
        result.notes].filter(Boolean).join('\n\n'),
      buttons: english ? ['Download update', 'Remind me later', 'Skip this version'] : ['下载更新', '稍后提醒', '跳过此版本'],
      cancelId: 1,
    });
    if (quitting || result !== updateState) return;
    if (response === 0) {
      downloadUpdate();
      return;
    }
    if (heldSurface && surface === 'settings') {
      surface = null;
      repaint();
    }
    return response === 2 ? 'skip' : 'later';
  }

  async function verifiedUpdate(result) {
    const context = releaseContext(result.repair);
    const cold = result.kind === 'cold-installer';
    const channel = cold ? await installerChannel(context.current.target) : undefined;
    const verified = verifyRelease(result.proof, {...context, channel});
    if (verified.status !== 'available' || verified.verified.sha256 !== result.verified.sha256
        || (verified.kind === 'cold-installer') !== cold || (cold && verified.asset.name !== result.asset.name)) {
      throw updateError('REPACKAGED');
    }
    return verified;
  }

  async function repairHost() {
    if (quitting || switchingRole || updateLocked() || updateState.status !== 'repair-required'
        || !repairRequired || config().role !== 'host') return;
    installing = true;
    const base = initialUpdateState(fullVersion);
    showSettings();
    setUpdate({...base, status: 'checking'});
    try {
      // Only an explicit repair request may offer a signed native installer
      // for the same version. Never re-stage a quarantined business release.
      const result = await checkForDesktopUpdate({request, ...releaseContext(true)});
      if (result.status !== 'available' || result.kind !== 'cold-installer') throw updateError(result.errorCode || 'INVALID_VERSION');
      store.update({updates: {verified_release: result.verified}});
      setUpdate(result);
    } catch (error) {
      setUpdate({...base, status: 'repair-required', errorCode: error.code});
    } finally {
      installing = false;
      updateNativeMenus();
    }
  }

  async function abortPendingStartupForUpdate() {
    startupSkip?.();
    if (config().role === 'host') {
      if (['starting', 'restarting', 'stopping'].includes(host.state.phase)) {
        hostWanted = false;
        disposeCanvas();
        repaint();
        await host.stop().catch(() => {});
      }
    } else if (config().role === 'member' && !canvas && member.state.phase !== 'idle') {
      member.stop();
    }
  }

  function downloadUpdate() {
    if (quitting || switchingRole || updateLocked() || hostInMaintenance()
        || !['available', 'cancelled', 'download-failed'].includes(updateState.status)) return;
    const result = {...updateState, errorCode: null, blocking_reasons: [], blocking_count: 0};
    const controller = new AbortController();
    transfer = {controller};
    setUpdate({...result, status: 'downloading', percent: 0});
    showSettings();
    transfer.finished = (async () => {
      await abortPendingStartupForUpdate();
      controller.signal.throwIfAborted();
      const verified = await verifiedUpdate(result);
      const options = {
        request, directory: updatesDir, signal: controller.signal,
        onProgress: (bytes, total) => {
          const percent = Math.floor(100 * bytes / total);
          if (percent !== updateState.percent) setUpdate({...result, status: 'downloading', percent});
        },
        onVerify: () => setUpdate({...result, status: 'verifying'}),
      };
      if (verified.kind === 'cold-installer') {
        const file = await downloadInstaller({...options, asset: verified.asset});
        setUpdate({...result, status: 'ready', file});
      } else {
        const staged = await downloadAppBundle({...options, update: verified, stage: ({bytes, archivePath, mode}) => {
          const tree = parseAndVerifyAppTree(bytes, verified.meta);
          const {version, release_sequence} = verified.meta;
          return overlayStore.stageOverlay({version, release_sequence, tree, archivePath, mode, baseProjectDir: runtime.projectDir});
        }});
        controller.signal.throwIfAborted();
        saveReleaseProof(updatesDir, staged.version, result.proof);
        setUpdate({...result, ...verified, status: 'ready', staged});
      }
    })().catch(error => {
      if (controller.signal.aborted) setUpdate({...result, status: 'cancelled'});
      else setUpdate({...result, status: 'download-failed', errorCode: error.code || 'DOWNLOAD_FAILED'});
    }).finally(() => {
      transfer = null;
      if (!quitting && updateState.status === 'ready') installUpdate();
      else updateNativeMenus();
    });
  }

  function cancelUpdate() {
    if (updateState.status === 'downloading') transfer?.controller.abort();
  }

  async function openInstaller(file, channel) {
    if (channel === 'dmg') {
      await promisify(execFile)('/usr/bin/hdiutil', ['attach', '-readonly', '-autoopen', file], {timeout: 60000});
      return;
    }
    const [command, args] = installerCommand(file, channel);
    const child = spawn(command, args, {detached: true, stdio: 'ignore', windowsHide: false});
    await once(child, 'spawn');
    child.unref();
  }

  async function prepareShutdown(result, running) {
    setUpdate({...result, status: 'saving'});
    if (running) {
      await updateAnnouncement(host.state, true).catch(() => {});
      // Allow one member health tick plus a five-second canvas save while the
      // old host still accepts writes. The backend then closes admission.
      if (lanInterfaces().length) await delay(MEMBER_HEALTH_INTERVAL + 5500);
    }
    if (!await savePages()) throw updateError('SAVE_PENDING');
    if (running && (host.state.host !== running || host.state.phase !== 'running')) throw updateError('HOST_BUSY');
    if (canvas) canvas.savedForUpdate = true;
  }

  async function finishHotUpdate(outcome, english) {
    repairRequired = outcome.status === 'repair-required';
    if (outcome.runtime) runtime = outcome.runtime;
    setUpdate({...versionState(), status: outcome.status});
    if (outcome.status !== 'updated') {
      await updateDialog({
        type: 'warning', title: 'Reroll', message: publicUpdateState(updateState, english).message,
        buttons: [english ? 'OK' : '好'],
      });
    }
    if (!repairRequired) {
      surface = null;
      hostWanted = true;
      repaint();
    }
  }

  async function confirmForceUpdate(english, blockingCount, blockingReasons) {
    const t = (zh, en) => english ? en : zh;
    const reasons = blockerText(blockingReasons, t);
    const unresponsive = !blockingCount && !reasons;
    const detail = unresponsive
      ? t(
        '主机服务未能及时响应安全停机请求。\n\n选择「强制停止并立即更新」会强制停止当前无响应的主机进程并继续更新。',
        'The host service didn’t respond to the safe shutdown request in time.\n\nForcing an update stops the unresponsive host process and continues updating.',
      )
      : t(
        `仍有 ${blockingCount || 1} 项任务未完成${reasons ? `（${reasons}）` : ''}。\n\n选择「中止任务并立即更新」会中止当前卡住的本地任务并立刻应用更新；已提交到云端且可恢复的任务会在重启后继续查询。`,
        `${blockingCount || 1} active task${blockingCount === 1 ? '' : 's'} ${blockingCount === 1 ? 'is' : 'are'} still running${reasons ? ` (${reasons})` : ''}.\n\nStopping stuck tasks ends hung local tasks and applies the update now. Cloud tasks with a saved task ID will resume checking after restart.`,
      );
    const {response} = await updateDialog({
      type: 'warning',
      title: 'Reroll',
      message: unresponsive
        ? t('主机服务无响应，是否强制停止并立即更新？', 'The host isn’t responding. Force stop and update now?')
        : t('等待任务完成超时，是否中止卡住的任务并立即更新？', 'Timed out waiting for active tasks. Stop stuck tasks and update now?'),
      detail,
      buttons: [
        unresponsive
          ? t('强制停止并立即更新', 'Force stop and update')
          : t('中止任务并立即更新', 'Stop stuck tasks and update'),
        t('取消更新', 'Cancel update'),
      ],
      cancelId: 1,
    });
    return response === 0;
  }

  async function installUpdate() {
    if (quitting || updateLocked() || switchingRole || hostInMaintenance() || !['ready', 'install-failed'].includes(updateState.status)) return;
    installing = true;
    updateNativeMenus();
    const result = {...updateState, errorCode: null, blocking_count: 0, blocking_reasons: []};
    const hosting = config().role === 'host';
    const english = config().language === 'en';
    const mac = result.asset.channel === 'dmg';
    const hot = result.kind !== 'cold-installer';
    let stopped = false;
    try {
      await commands;
      await abortPendingStartupForUpdate();
      const running = hosting && host.state.host;
      const {response} = await updateDialog(hot ? (running ? {
        type: 'info', title: 'Reroll',
        message: english ? 'Update and restart host? Connected members will briefly reconnect.' : '更新并重启主机，成员会短暂断线',
        detail: english ? 'Reroll will wait for active tasks to finish.' : '主机会等待正在运行的任务完成。',
        buttons: [english ? 'Update and restart host' : '更新并重启主机', english ? 'Later' : '稍后'],
        cancelId: 1,
      } : {
        type: 'info', title: 'Reroll',
        message: english ? `Update to Reroll ${result.latestVersion} and start host?` : `更新至 Reroll ${result.latestVersion} 并启动主机？`,
        detail: english ? 'Reroll will start the host with the new version and open the canvas.' : 'Reroll 将直接以新版本启动主机并打开画布。',
        buttons: [english ? 'Update and start host' : '更新并启动主机', english ? 'Later' : '稍后'],
        cancelId: 1,
      }) : {
        type: 'info', title: 'Reroll', message: english ? `Install Reroll ${result.latestVersion}?` : `安装 Reroll ${result.latestVersion}？`,
        detail: [
          mac ? (english
            ? 'Reroll will open the disk image and quit. Drag Reroll to Applications, choose Replace, then reopen Reroll.'
            : '打开磁盘映像后，Reroll 将退出。请将 Reroll 拖入「应用程序」，选择「替换」，再重新打开 Reroll。')
            : (english ? 'Reroll will quit and start the installer.' : 'Reroll 将退出并启动安装程序。'),
          hosting && running ? (english
            ? 'Team members will disconnect briefly. The host will wait for active tasks to finish before shutting down.'
            : '组员会短暂断线。主机会等待正在运行的任务完成后再停机。') : '',
        ].filter(Boolean).join('\n\n'),
        buttons: [mac ? (english ? 'Open installer' : '打开安装包') : (english ? 'Quit and install' : '退出并安装'),
          english ? 'Later' : '稍后'],
        cancelId: 1,
      });
      if (response !== 0) return;
      const recheck = async () => {
        setUpdate({...result, status: 'verifying'});
        const {asset, meta} = await verifiedUpdate(result);
        if (hot) {
          if (!hosting || result.staged.tree_sha256 !== meta.tree_sha256
              || result.staged.version !== meta.version) throw updateError('INVALID_VERSION');
          return verifyRuntime({...result.staged, mode: 'overlay'});
        }
        if (result.file !== path.join(updatesDir, asset.name)) throw updateError('INVALID_FILE');
        await verifyInstaller(result.file, asset);
      };
      await recheck();
      if (hot && !config().host.team_name?.trim()) throw updateError('HOST_OFFLINE');
      showSettings();
      if (running || canvas) await prepareShutdown(result, running);
      if (hosting) {
        const runHostMaintenance = async (force = false) => {
          setUpdate({...result, status: 'waiting-host', blocking_count: 0, blocking_reasons: []});
          const progress = ({state, blocking_count, blocking_reasons}) => {
            const status = ['trial', 'rolling-back'].includes(state) ? state : 'waiting-host';
            setUpdate({...result, status, blocking_count, blocking_reasons});
          };
          if (hot) {
            const {version, release_sequence} = result.meta;
            const outcome = await host.applyOverlay({
              config: config(), overlayStore, version, release_sequence, progress, verifyRuntime, force,
            });
            await finishHotUpdate(outcome, english);
            return true;
          }
          await host.shutdownForUpdate({progress, force});
          stopped = Boolean(running);
          if (running) await recheck();
          return false;
        };
        try {
          if (await runHostMaintenance(false)) return;
        } catch (error) {
          const reasons = updateState.blocking_reasons || [];
          const workspaceBusy = error.code === 'HOST_WORKSPACE_BUSY'
            || reasons.some(reason => reason === 'workspace_move' || reason === 'workspace_switch');
          const canOfferForce = Boolean(running) && !workspaceBusy
            && ['HOST_TIMEOUT', 'HOST_BUSY'].includes(error.code);
          if (!canOfferForce) throw error;
          const confirmed = await confirmForceUpdate(english, updateState.blocking_count, reasons);
          if (!confirmed || quitting) throw error;
          if (await runHostMaintenance(true)) return;
        }
      }
      await openInstaller(result.file, result.asset.channel).catch(() => { throw updateError('OPEN_FAILED'); });
      installing = false;
      app.quit();
    } catch (error) {
      const retryOpen = error.code?.startsWith('HOST_') || ['OPEN_FAILED', 'SAVE_PENDING'].includes(error.code);
      setUpdate({
        ...result, status: retryOpen ? 'install-failed' : 'download-failed', errorCode: error.code || 'OPEN_FAILED',
        blocking_reasons: updateState.blocking_reasons, blocking_count: updateState.blocking_count,
      });
      if (canvas) canvas.savedForUpdate = false;
      if (stopped && !quitting) await host.start(config()).catch(() => {});
      if (host.state.phase === 'running') await updateAnnouncement(host.state).catch(() => {});
      if (error.code === 'SAVE_PENDING') {
        surface = null;
        repaint();
        await updateDialog({type: 'warning', title: 'Reroll', message: publicUpdateState(updateState, english).message,
          buttons: [english ? 'Keep editing' : '继续编辑']});
      } else showSettings();
    } finally {
      installing = false;
      updateNativeMenus();
    }
  }

  const updateActions = {
    check_for_updates: () => checks.run(true),
    download_update: downloadUpdate,
    cancel_update: cancelUpdate,
    install_update: installUpdate,
    repair_host: repairHost,
    skip_startup_check: () => { startupSkip?.(); },
  };

  function updateNativeMenus() {
    if (quitting) return;
    const current = config();
    const hosting = current.role === 'host';
    const english = current.language === 'en';
    const address = hosting && Boolean(hostAddress());
    const running = hosting && host.state.phase === 'running';
    const info = publicUpdateState(updateState, english);
    const locked = updateLocked();
    const key = [current.role, english, address, running, locked, switchingRole, canvas?.deferred, info.status, info.message].join(':');
    if (menuKey === key) return;
    menuKey = key;
    const item = (zh, en, click, enabled = true) => ({label: english ? en : zh, click, enabled});
    const updates = [
      item('检查更新…', 'Check for updates…', updateActions.check_for_updates, !locked && !info.busy && !(hosting && repairRequired)),
    ];
    if (info.message && (info.action || info.busy || info.failed)) {
      updates.push({label: info.message, enabled: false});
    }
    if (info.action) updates.push({label: info.button, click: updateActions[info.action], enabled: !installing && !switchingRole});
    const items = [
      item('关于 Reroll', 'About Reroll', () => app.showAboutPanel()),
      item('打开 Reroll', 'Open Reroll', reveal),
      ...(canvas?.deferred ? [item('刷新画布', 'Refresh canvas', () => {
        if (!canvas || updateLocked()) return;
        canvas.deferred = null;
        surface = null;
        reveal();
        repaint();
      }, !locked)] : []),
      {...item('桌面设置', 'Desktop settings', showSettings), accelerator: 'CmdOrCtrl+,'},
      ...updates,
      {type: 'separator'},
      item('复制局域网地址', 'Copy LAN address', copyAddress, address),
      item('重启主机服务', 'Restart host service', () => {
        if (!switchingRole && canRun('restart_host')) host.restart().catch(() => {});
      }, running && !locked && !switchingRole),
      {type: 'separator'},
      {...item('退出 Reroll', 'Quit Reroll', () => app.quit(), !locked && !switchingRole), accelerator: 'CmdOrCtrl+Q'},
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {label: 'Reroll', submenu: items},
      {role: 'editMenu'},
      {role: 'windowMenu'},
    ]));
    if (!hosting) {
      tray?.destroy();
      tray = null;
      return;
    }
    if (!tray) {
      const trayIcon = nativeImage.createFromPath(trayIconPath);
      if (process.platform === 'darwin') trayIcon.setTemplateImage(true);
      tray = new Tray(trayIcon);
      tray.setToolTip('Reroll');
      tray.on('double-click', reveal);
    }
    tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  function syncLoginItem() {
    if (process.env.REROLL_DESKTOP_SKIP_LOGIN_ITEMS === '1' || !['darwin', 'win32'].includes(process.platform)) return;
    const current = config();
    const openAtLogin = current.role === 'host' && current.host.auto_start;
    const args = app.isPackaged ? [] : [app.getAppPath()];
    if (app.getLoginItemSettings({path: process.execPath, args}).openAtLogin !== openAtLogin) {
      app.setLoginItemSettings({openAtLogin, path: process.execPath, args});
    }
  }

  function serialize(work) {
    const operation = commands.then(() => {
      if (quitting || updateLocked()) throw new Error('Reroll is busy');
      return work();
    });
    commands = operation.catch(() => {});
    return operation;
  }

  async function applySettings(update) {
    if (!keySubset(update, ['role', 'language', 'host']) || Object.keys(update).length !== 1) throw new Error('Invalid desktop settings');
    const current = config();
    if ('language' in update) {
      if (!['zh', 'en'].includes(update.language)) throw new Error('Invalid language');
      store.update(update);
    } else if ('role' in update) {
      if (!['host', 'member'].includes(update.role)) throw new Error('Invalid desktop role');
      if (current.role !== update.role) {
        if (hostChanging()) throw updateError('HOST_BUSY');
        switchingRole = true;
        try {
          if (current.role === 'host') await host.stop();
          member.stop();
          await discovery.close();
          if (quitting) return;
          disposeCanvas();
          store.update(update);
          surface = null;
          hostWanted = false;
          selectedFolder = null;
          if (update.role === 'member') {
            await discovery.start();
            if (!quitting) member.follow(current.member);
          }
        } finally {
          switchingRole = false;
        }
        setUpdate(versionState());
        checks.roleChanged();
      }
    } else {
      const fields = update.host;
      if (current.role !== 'host' || !keySubset(fields, ['team_name', 'workspace_dir', 'minimize_to_tray', 'auto_start'])
          || !isLabel(fields.team_name) || !fields.team_name.trim() || typeof fields.minimize_to_tray !== 'boolean'
          || typeof fields.auto_start !== 'boolean'
          || ![null, current.host.workspace_dir, selectedFolder].includes(fields.workspace_dir)) {
        throw new Error('Invalid host settings');
      }
      store.update({host: {...current.host, ...fields, team_name: fields.team_name.trim()}});
    }
    syncLoginItem();
    repaint();
  }

  function showTeams() {
    if (config().role !== 'member') throw new Error('The member edition is required');
    member.stop();
    surface = 'teams';
    repaint();
    return discovery.scan();
  }

  function startHost() {
    const current = config();
    if (current.role !== 'host' || switchingRole || updateLocked()) throw new Error('The host edition is required');
    if (repairRequired) {
      showSettings();
      return Promise.reject(updateError('REPAIR_REQUIRED'));
    }
    hostWanted = true;
    surface = null;
    repaint();
    return host.start(current).then(() => undefined);
  }

  const actions = {
    get_desktop_state: [0, snapshot],
    save_desktop_config: [1, update => serialize(() => applySettings(update))],
    pick_workspace_directory: [0, async () => {
      if (config().role !== 'host') throw new Error('The host edition is required');
      const result = await dialog.showOpenDialog(window, {
        defaultPath: config().host.workspace_dir || homedir(),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled) return null;
      selectedFolder = result.filePaths[0] ?? null;
      return selectedFolder;
    }],
    get_local_lan_ips: [0, () => lanInterfaces().map(entry => entry.ip)],
    start_host: [0, startHost],
    stop_host: [0, () => {
      if (config().role !== 'host') throw new Error('The host edition is required');
      hostWanted = false;
      disposeCanvas();
      repaint();
      return host.stop();
    }],
    scan_lan_hosts: [0, async () => {
      if (config().role !== 'member') return [];
      await discovery.scan();
      return discovery.list();
    }],
    bind_member: [1, async data => {
      if (config().role !== 'member' || !keySubset(data, ['baseUrl', 'expectedTeamId'])
          || (data.expectedTeamId != null && !isTeamId(data.expectedTeamId))) {
        throw new Error('Invalid design team');
      }
      await member.connect(data.baseUrl, data.expectedTeamId);
      if (config().role !== 'member') return;
      surface = null;
      repaint();
    }],
    resume_member: [0, () => {
      if (config().role !== 'member') throw new Error('The member edition is required');
      surface = null;
      member.follow(config().member);
      repaint();
    }],
    show_team_picker: [0, showTeams],
    show_desktop_settings: [0, showSettings],
    ...Object.fromEntries(Object.entries(updateActions).map(([name, handler]) => [name, [0, handler]])),
  };

  for (const [action, [arity, handler]] of Object.entries(actions)) {
    ipcMain.handle('reroll-desktop:' + action, (event, ...args) => {
      if (!canRun(action)
          || !allowedShellSender(event, shellView?.webContents) || args.length !== arity) {
        throw new Error('Desktop action denied');
      }
      return handler(...args);
    });
  }

  app.on('second-instance', reveal);
  app.on('activate', reveal);
  app.on('before-quit', event => {
    if (quitReady) return;
    event.preventDefault();
    if (switchingRole || !canRun('quit')) return;
    quitting = true;
    member.stop();
    shutdown().finally(() => { quitReady = true; app.quit(); });
  });

  async function shutdown() {
    checks.stop();
    transfer?.controller.abort();
    await transfer?.finished;
    await Promise.allSettled([host.stop(), discovery.close()]);
    disposeCanvas();
    tray?.destroy();
    tray = null;
  }

  const startupTimeoutMs = (() => {
    const raw = Number(process.env.REROLL_DESKTOP_STARTUP_UPDATE_TIMEOUT_MS);
    return Number.isSafeInteger(raw) && raw >= 200 && raw <= 30000 ? raw : 5000;
  })();

  async function launchConfiguredWorkspace() {
    if (quitting || switchingRole || updateLocked() || surface === 'settings') return;
    const current = config();
    if (current.role === 'host' && current.host.team_name) {
      if (host.state.phase !== 'stopped') return;
      startHost().then(() => {
        if (runtime?.failedVersion && !quitting && host.state.phase === 'running') {
          const english = config().language === 'en';
          return updateDialog({type: 'warning', title: 'Reroll',
            message: publicUpdateState({...initialUpdateState(fullVersion), status: 'rolled-back'}, english).message,
            buttons: [english ? 'OK' : '好']});
        }
      }).catch(() => {});
    } else if (current.role === 'member') {
      await discovery.start();
      if (!quitting && !updateLocked() && surface !== 'settings' && config().role === 'member') {
        member.follow(config().member);
      }
    }
  }

  async function runStartupSequence() {
    const current = config();
    const hasWorkspace = (current.role === 'host' && Boolean(current.host.team_name)) || current.role === 'member';
    if (!hasWorkspace) {
      checks.start();
      return;
    }
    checks.start({runStartup: false});
    if (checks.shouldCheckStartup()) {
      startupChecking = true;
      repaint();
      await Promise.race([shellLoaded, delay(1000)]);
      if (quitting) return;
      const skip = Promise.withResolvers();
      startupSkip = () => skip.resolve('skipped');
      const timeout = new AbortController();
      try {
        const startupCheck = checks.runStartup();
        const race = await Promise.race([
          startupCheck.checked.then(info => ({kind: 'checked', info})),
          delay(startupTimeoutMs, {kind: 'timeout'}, {signal: timeout.signal}),
          skip.promise.then(() => ({kind: 'skipped'})),
        ]);
        startupChecking = false;
        startupSkip = null;
        repaint();
        if (race.kind === 'checked' && race.info?.willPrompt) {
          // Hold workspace boot while the user decides on the startup update prompt.
          if (!canvas && surface === null) {
            surface = 'settings';
            repaint();
          }
          await startupCheck.finished;
          if (quitting || updateLocked()
              || ['downloading', 'verifying', 'ready', 'saving', 'waiting-host', 'trial', 'rolling-back'].includes(updateState.status)) {
            return;
          }
          if (surface === 'settings') {
            surface = null;
            repaint();
          }
        }
      } catch {
        startupChecking = false;
        startupSkip = null;
        repaint();
      } finally {
        timeout.abort();
        startupChecking = false;
        startupSkip = null;
      }
    }
    await launchConfiguredWorkspace();
  }

  process.on('SIGTERM', () => app.quit());
  process.on('SIGINT', () => app.quit());
  syncLoginItem();
  openWindow();
  await runStartupSequence();
}
