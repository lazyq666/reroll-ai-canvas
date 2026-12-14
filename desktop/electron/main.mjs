import {app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, protocol, session, Tray, WebContentsView} from 'electron';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir, hostname} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {DesktopConfigStore, desktopDataDirectory, isLabel, isTeamId} from './config.mjs';
import {LanDiscovery} from './discovery.mjs';
import {hostOrigin} from './health.mjs';
import {HostManager} from './host-manager.mjs';
import {MemberConnection} from './member-connection.mjs';
import {lanInterfaces} from './network.mjs';
import {SHELL_URL, allowedShellSender, denyPermissions, guardCanvas, guardShell, rendererPreferences} from './security.mjs';
import {downloadInstaller, updateError, updateTransport, verifyInstaller} from './update-downloader.mjs';
import {trustedUpdateKeys} from './update-keys.mjs';
import {
  checkForDesktopUpdate, initialUpdateState, installedRelease, installerChannel, installerCommand,
  publicUpdateState, resolveUpdateRepo, updateScheduler, verifyRelease,
} from './updates.mjs';

const assets = fileURLToPath(new URL('../ui', import.meta.url));
const icon = fileURLToPath(new URL('../icons/32x32.png', import.meta.url));
const trayIconPath = fileURLToPath(new URL('../icons/trayTemplate.png', import.meta.url));
const windowIcon = process.platform === 'win32' ? {icon} : {};
const preload = fileURLToPath(new URL('./preload-shell.cjs', import.meta.url));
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
  let fullVersion = null;
  let versionError;
  try { fullVersion = readInstalled().version; } catch (error) { versionError = error.code; }
  app.setAboutPanelOptions({applicationVersion: fullVersion || '—', version: ''});
  let updateState = initialUpdateState(fullVersion);
  if (versionError) Object.assign(updateState, {status: 'error', errorCode: versionError});
  else if (process.env.REROLL_DESKTOP_DISABLE_UPDATE_CHECK === '1') updateState.status = 'disabled';
  let transfer = null;
  let installing = false;
  let window, shellView, canvas, tray;
  let menuKey = '';
  let surface = null;
  let hostWanted = false;
  let quitting = false;
  let quitReady = false;
  let switchingRole = false;
  let selectedFolder = null;
  let layoutRevision = 0;
  let commands = Promise.resolve();

  const host = new HostManager({
    stateDir: store.hostState,
    packaged: app.isPackaged,
    change: state => {
      updateAnnouncement(state).catch(() => {});
      repaint();
    },
  });
  const member = new MemberConnection({
    candidates: teamId => discovery.endpoints(teamId),
    save: binding => store.update({member: binding}),
    change: () => repaint(),
  });

  async function updateAnnouncement(state) {
    const running = state.phase === 'running' && state.host;
    if (!running) {
      await discovery.advertise(null);
      return;
    }
    const {team_id, team_name, app_version} = running.status;
    await discovery.start();
    if (host.state.host !== running || store.value.role !== 'host') return;
    const machine = hostname().split('.')[0];
    await discovery.advertise({
      team_id, team_name, app_version, port: running.port,
      host_name: isLabel(machine) ? machine : 'Reroll',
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
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      host: {phase: state.phase, host: state.host ? {port: state.host.port} : null},
      discovery: discovery.advertising,
      update: {...publicUpdateState(updateState, current.language === 'en'), installing},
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
    if (quitting || canvas?.view.webContents !== owner) return;
    const popup = new BrowserWindow({
      width: 1000, height: 740, title: 'Reroll', show: false, webPreferences: preferences, ...windowIcon,
    });
    popups.add(popup);
    popup.on('closed', () => popups.delete(popup));
    guardCanvas(popup.webContents, origin);
    popup.once('ready-to-show', () => popup.show());
    popup.loadURL(url).catch(() => popup.isDestroyed() || popup.destroy());
  }

  async function refreshCanvas(revision) {
    if (!window || quitting) return;
    const screen = getScreen();
    if (screen !== 'canvas') {
      if (canvas && (config().role !== canvas.role || screen === 'teams' || screen === 'waiting' || host.state.phase === 'failed')) {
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
    const generation = local?.pid ?? endpoint.team_id;
    if (canvas?.profile === profile && canvas.origin === base.origin && canvas.generation === generation) return;
    const partition = await canvasSession(profile);
    if (revision !== layoutRevision || !window) return;

    if (!canvas || canvas.profile !== profile || canvas.origin !== base.origin) {
      disposeCanvas();
      const preferences = rendererPreferences(partition);
      const view = new WebContentsView({webPreferences: preferences});
      const contents = view.webContents;
      guardCanvas(contents, base.origin, url => openPopup(url, base.origin, preferences, contents));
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
    bounds();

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
      // This transfers data to the one loopback setup document without giving Canvas an IPC bridge.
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
    shellView = new WebContentsView({webPreferences: rendererPreferences(shellSession, preload)});
    const contents = shellView.webContents;
    guardShell(contents);
    window.contentView.addChildView(shellView);
    window.on('resize', bounds);
    window.on('close', event => {
      if (installing) {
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
    contents.loadURL(SHELL_URL).then(() => window?.show()).catch(error => {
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
    busy: () => quitting || installing || Boolean(transfer),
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

  function currentRelease() {
    const current = readInstalled();
    if (current.version !== fullVersion) throw updateError('INVALID_VERSION');
    return current;
  }

  async function checkUpdate(signal) {
    const base = initialUpdateState(fullVersion);
    setUpdate({...base, status: 'checking'});
    let result;
    try {
      const current = currentRelease();
      const channel = await installerChannel(current.target);
      result = await checkForDesktopUpdate({
        request, current, channel, repo, keys, pin: config().updates.verified_release, signal,
      });
    } catch (error) {
      result = {...base, status: 'error', errorCode: error.code};
    }
    setUpdate(result);
    return result;
  }

  async function showUpdateDialog(result) {
    if (quitting) return;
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
    const {response} = await updateDialog({
      title, type: 'info', message: info.message,
      detail: [`Reroll ${fullVersion} → ${result.latestVersion}  ·  ${(result.asset.size / 1024 ** 2).toFixed(1)} MB`,
        result.notes].filter(Boolean).join('\n\n'),
      buttons: english ? ['Download update', 'Remind me later', 'Skip this version'] : ['下载更新', '稍后提醒', '跳过此版本'],
      cancelId: 1,
    });
    if (quitting) return;
    if (response === 0) downloadUpdate();
    else return response === 2 ? 'skip' : 'later';
  }

  function verifiedAsset(result, current, channel) {
    const verified = verifyRelease(result.proof, {current, channel, repo, keys, pin: config().updates.verified_release});
    if (verified.status !== 'available' || verified.asset.name !== result.asset.name
        || verified.asset.sha256 !== result.asset.sha256) throw updateError('REPACKAGED');
    return verified.asset;
  }

  function downloadUpdate() {
    if (quitting || installing || transfer || !['available', 'cancelled', 'download-failed'].includes(updateState.status)) return;
    const result = {...updateState, errorCode: null, blocking_reasons: [], blocking_count: 0};
    const controller = new AbortController();
    transfer = {controller};
    setUpdate({...result, status: 'downloading', percent: 0});
    showSettings();
    transfer.finished = (async () => {
      const current = currentRelease();
      const asset = verifiedAsset(result, current, await installerChannel(current.target));
      const file = await downloadInstaller({
        request, directory: path.join(directory, 'updates'), asset, signal: controller.signal,
        onProgress: (bytes, total) => {
          const percent = Math.floor(100 * bytes / total);
          if (percent !== updateState.percent) setUpdate({...result, status: 'downloading', percent});
        },
        onVerify: () => setUpdate({...result, status: 'verifying'}),
      });
      setUpdate({...result, status: 'ready', file});
    })().catch(error => {
      if (controller.signal.aborted) setUpdate({...result, status: 'cancelled'});
      else setUpdate({...result, status: 'download-failed', errorCode: error.code || 'DOWNLOAD_FAILED'});
    }).finally(() => {
      transfer = null;
      if (!quitting && updateState.status === 'ready') installUpdate();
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

  async function installUpdate() {
    if (quitting || installing || transfer || switchingRole || !['ready', 'install-failed'].includes(updateState.status)) return;
    installing = true;
    updateNativeMenus();
    const result = {...updateState, errorCode: null, blocking_count: 0, blocking_reasons: []};
    const hosting = config().role === 'host';
    const english = config().language === 'en';
    const mac = result.asset.channel === 'dmg';
    let stopped = false;
    try {
      await commands;
      const {response} = await updateDialog({
        type: 'info', title: 'Reroll', message: english ? `Install Reroll ${result.latestVersion}?` : `安装 Reroll ${result.latestVersion}？`,
        detail: [
          mac ? (english
            ? 'Reroll will open the disk image and quit. Drag Reroll to Applications, choose Replace, then reopen Reroll.'
            : '打开磁盘映像后，Reroll 将退出。请将 Reroll 拖入「应用程序」，选择「替换」，再重新打开 Reroll。')
            : (english ? 'Reroll will quit and start the installer.' : 'Reroll 将退出并启动安装程序。'),
          hosting ? (english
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
        const current = currentRelease();
        const asset = verifiedAsset(result, current, await installerChannel(current.target));
        if (result.file !== path.join(directory, 'updates', asset.name)) throw updateError('INVALID_FILE');
        await verifyInstaller(result.file, asset);
      };
      await recheck();
      if (hosting) {
        const running = Boolean(host.state.host);
        showSettings();
        setUpdate({...result, status: 'waiting-host'});
        await host.shutdownForUpdate({progress: ({blocking_count, blocking_reasons}) => {
          setUpdate({...result, status: 'waiting-host', blocking_count, blocking_reasons});
        }});
        stopped = running;
        if (running) await recheck();
      }
      await openInstaller(result.file, result.asset.channel).catch(() => { throw updateError('OPEN_FAILED'); });
      installing = false;
      app.quit();
    } catch (error) {
      const retryOpen = error.code?.startsWith('HOST_') || error.code === 'OPEN_FAILED';
      setUpdate({
        ...result, status: retryOpen ? 'install-failed' : 'download-failed', errorCode: error.code || 'OPEN_FAILED',
        blocking_reasons: updateState.blocking_reasons,
      });
      if (stopped && !quitting) await host.start(config()).catch(() => {});
      showSettings();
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
  };

  function updateNativeMenus() {
    if (quitting) return;
    const current = config();
    const hosting = current.role === 'host';
    const english = current.language === 'en';
    const address = hosting && Boolean(hostAddress());
    const running = hosting && host.state.phase === 'running';
    const info = publicUpdateState(updateState, english);
    const key = `${current.role}:${english}:${address}:${running}:${installing}:${info.status}:${info.message}`;
    if (menuKey === key) return;
    menuKey = key;
    const item = (zh, en, click, enabled = true) => ({label: english ? en : zh, click, enabled});
    const updates = [
      item('检查更新…', 'Check for updates…', updateActions.check_for_updates, !installing && !info.busy),
    ];
    if (info.message && (info.action || info.busy || info.failed)) {
      updates.push({label: info.message, enabled: false});
    }
    if (info.action) updates.push({label: info.button, click: updateActions[info.action], enabled: !installing});
    const items = [
      item('关于 Reroll', 'About Reroll', () => app.showAboutPanel()),
      item('打开 Reroll', 'Open Reroll', reveal),
      {...item('桌面设置', 'Desktop settings', showSettings), accelerator: 'CmdOrCtrl+,'},
      ...updates,
      {type: 'separator'},
      item('复制局域网地址', 'Copy LAN address', copyAddress, address),
      item('重启主机服务', 'Restart host service', () => {
        if (!installing && !quitting) host.restart().catch(() => {});
      }, running && !installing),
      {type: 'separator'},
      {...item('退出 Reroll', 'Quit Reroll', () => app.quit(), !installing), accelerator: 'CmdOrCtrl+Q'},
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
      if (quitting || installing) throw new Error('Reroll is busy');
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
    if (current.role !== 'host' || switchingRole) throw new Error('The host edition is required');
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
      if (quitting || (installing && !['get_desktop_state', 'get_local_lan_ips', 'scan_lan_hosts'].includes(action))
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
    if (quitting || installing) return;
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

  process.on('SIGTERM', () => app.quit());
  process.on('SIGINT', () => app.quit());
  syncLoginItem();
  openWindow();
  if (config().role === 'host' && config().host.team_name) startHost().catch(() => {});
  if (config().role === 'member') {
    await discovery.start();
    member.follow(config().member);
  }
  checks.start();
}
