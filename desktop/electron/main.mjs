import {app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, protocol, session, shell, Tray, WebContentsView} from 'electron';
import {mkdirSync, readFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {homedir, hostname} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DesktopConfigStore, desktopDataDirectory, isLabel, isTeamId} from './config.mjs';
import {LanDiscovery} from './discovery.mjs';
import {hostOrigin} from './health.mjs';
import {HostManager} from './host-manager.mjs';
import {MemberConnection} from './member-connection.mjs';
import {lanInterfaces} from './network.mjs';
import {SHELL_URL, allowedShellSender, denyPermissions, guardCanvas, guardShell, rendererPreferences} from './security.mjs';
import {checkForDesktopUpdate, initialUpdateState, isAllowedReleaseUrl, releasesPageUrl, resolveUpdateRepo} from './updates.mjs';

const assets = fileURLToPath(new URL('../ui', import.meta.url));
const icon = fileURLToPath(new URL('../icons/32x32.png', import.meta.url));
const trayIconPath = fileURLToPath(new URL('../icons/trayTemplate.png', import.meta.url));
const windowIcon = process.platform === 'win32' ? {icon} : {};
const preload = fileURLToPath(new URL('./preload-shell.cjs', import.meta.url));
const version = readVersion();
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

function readVersion() {
  for (const source of [
    path.join(process.resourcesPath, 'backend-runtime', 'VERSION'),
    fileURLToPath(new URL('../../VERSION', import.meta.url)),
  ]) {
    try { return readFileSync(source, 'utf8').trim(); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return app.getVersion();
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
  const updateRepo = resolveUpdateRepo(process.env);
  const updateApiUrl = process.env.REROLL_DESKTOP_UPDATE_API_URL?.trim() || null;
  let updateState = initialUpdateState(version, updateRepo);
  let activeUpdateCheck = null;
  let promptedUpdateVersion = null;
  let startupUpdateTimer = null;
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
      config: current, screen, version, error: current.role === 'host' ? state.error : null,
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      host: {phase: state.phase, host: state.host ? {port: state.host.port} : null},
      discovery: discovery.advertising,
      update: updateState,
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

  async function openReleasePage() {
    const target = isAllowedReleaseUrl(updateState.releaseUrl, updateRepo)
      ? updateState.releaseUrl
      : releasesPageUrl(updateRepo);
    await shell.openExternal(target);
    return target;
  }

  async function showUpdateDialog(result, {interactive = false} = {}) {
    if (quitting) return;
    const english = config().language === 'en';
    const parent = window && !window.isDestroyed() && window.isVisible() ? window : undefined;
    if (result.status === 'available' && result.latestVersion) {
      const summary = [
        english
          ? `Current version: ${result.currentVersion} → Latest: ${result.latestVersion}`
          : `当前版本：${result.currentVersion} → 最新版本：${result.latestVersion}`,
        english
          ? 'Download the new installer and install over your current copy to keep your workspace, accounts, and settings.'
          : '下载新版安装包并覆盖安装，即可保留现有工作区、账号与设置。',
        result.notes ? `\n${result.notes}` : '',
      ].filter(Boolean).join('\n');
      const {response} = await dialog.showMessageBox(parent, {
        type: 'info',
        title: english ? 'Update available' : '发现新版本',
        message: english
          ? `Reroll ${result.latestVersion} is available`
          : `发现 Reroll ${result.latestVersion}`,
        detail: summary,
        buttons: english
          ? ['Open download page', 'Later', 'Skip this version']
          : ['前往下载', '稍后提醒', '跳过此版本'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response === 0) {
        await openReleasePage().catch(() => {});
      } else if (response === 2) {
        store.update({updates: {dismissed_version: result.latestVersion}});
      }
      return;
    }
    if (!interactive) return;
    if (result.status === 'up-to-date') {
      await dialog.showMessageBox(parent, {
        type: 'info',
        title: english ? 'Check for updates' : '检查更新',
        message: english ? 'You’re up to date' : '当前已是最新版本',
        detail: english
          ? `Reroll ${result.currentVersion} is the latest available version.`
          : `当前版本 ${result.currentVersion} 已是最新发布的版本。`,
        buttons: [english ? 'OK' : '好'],
        defaultId: 0,
        noLink: true,
      });
      return;
    }
    if (result.status === 'no-release') {
      const {response} = await dialog.showMessageBox(parent, {
        type: 'info',
        title: english ? 'Check for updates' : '检查更新',
        message: english ? 'No desktop release published yet' : '尚未发布桌面版更新',
        detail: english
          ? `Current version: ${result.currentVersion}. No desktop installer release is published on GitHub Releases yet.`
          : `当前版本：${result.currentVersion}。GitHub Releases 上还没有可下载的桌面版安装包。`,
        buttons: english ? ['Open Releases', 'Close'] : ['打开发布页', '关闭'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response === 0) await openReleasePage().catch(() => {});
      return;
    }
    const {response} = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: english ? 'Check for updates' : '检查更新',
      message: english ? 'Couldn’t check for updates' : '检查更新失败',
      detail: result.errorCode === 'RATE_LIMITED'
        ? (english
          ? 'GitHub rate-limited this request. Try again later or open the Releases page.'
          : 'GitHub 访问频率暂时受限，请稍后再试或直接打开发布页查看。')
        : (english
          ? 'Couldn’t reach GitHub. Check your network or proxy settings, or open the Releases page.'
          : '无法连接到 GitHub，请检查网络或代理设置后重试，或直接打开发布页查看。'),
      buttons: english ? ['Open Releases', 'Close'] : ['打开发布页', '关闭'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) await openReleasePage().catch(() => {});
  }

  async function runUpdateCheck({interactive = false, promptOnAvailable = false} = {}) {
    if (quitting) return updateState;
    if (!activeUpdateCheck) {
      updateState = {...updateState, status: 'checking', errorCode: null};
      updateNativeMenus();
      activeUpdateCheck = checkForDesktopUpdate({
        currentVersion: version,
        repo: updateRepo,
        apiUrl: updateApiUrl,
        fetchImpl: (...args) => net.fetch(...args),
      }).then(result => {
        if (!quitting) {
          updateState = result;
          updateNativeMenus();
        }
        return result;
      }).finally(() => {
        activeUpdateCheck = null;
      });
    }
    const result = await activeUpdateCheck;
    if (quitting) return result;
    if (interactive) {
      if (result.status === 'available' && result.latestVersion) promptedUpdateVersion = result.latestVersion;
      await showUpdateDialog(result, {interactive: true});
    } else if (
      promptOnAvailable
      && result.status === 'available'
      && result.latestVersion
      && result.latestVersion !== config().updates.dismissed_version
      && result.latestVersion !== promptedUpdateVersion
    ) {
      promptedUpdateVersion = result.latestVersion;
      await showUpdateDialog(result, {interactive: false});
    }
    return result;
  }

  function updateNativeMenus() {
    if (quitting) return;
    const current = config();
    const hosting = current.role === 'host';
    const english = current.language === 'en';
    const address = hosting && Boolean(hostAddress());
    const running = hosting && host.state.phase === 'running';
    const updateTag = updateState.status === 'available' ? (updateState.latestVersion || '') : updateState.status;
    const key = `${current.role}:${english}:${address}:${running}:${updateTag}`;
    if (menuKey === key) return;
    menuKey = key;
    const item = (zh, en, click, enabled = true) => ({label: english ? en : zh, click, enabled});
    const updateItem = updateState.status === 'available' && updateState.latestVersion
      ? item(
        `发现新版本 (${updateState.latestVersion})…`,
        `Update available (${updateState.latestVersion})…`,
        () => { showUpdateDialog(updateState, {interactive: true}).catch(() => {}); },
      )
      : item(
        '检查更新…',
        'Check for updates…',
        () => { runUpdateCheck({interactive: true}).catch(() => {}); },
        updateState.status !== 'checking',
      );
    const items = [
      item('打开 Reroll', 'Open Reroll', reveal),
      {...item('桌面设置', 'Desktop settings', showSettings), accelerator: 'CmdOrCtrl+,'},
      updateItem,
      {type: 'separator'},
      item('复制局域网地址', 'Copy LAN address', copyAddress, address),
      item('重启主机服务', 'Restart host service', () => host.restart().catch(() => {}), running),
      {type: 'separator'},
      {...item('退出 Reroll', 'Quit Reroll', () => app.quit()), accelerator: 'CmdOrCtrl+Q'},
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
      if (quitting) throw new Error('Reroll is quitting');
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
    check_for_updates: [0, () => runUpdateCheck({interactive: false, promptOnAvailable: false})],
    open_release_page: [0, openReleasePage],
  };

  for (const [action, [arity, handler]] of Object.entries(actions)) {
    ipcMain.handle('reroll-desktop:' + action, (event, ...args) => {
      if (quitting || !allowedShellSender(event, shellView?.webContents) || args.length !== arity) {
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
    if (quitting) return;
    quitting = true;
    member.stop();
    shutdown().finally(() => { quitReady = true; app.quit(); });
  });

  async function shutdown() {
    if (startupUpdateTimer) {
      clearTimeout(startupUpdateTimer);
      startupUpdateTimer = null;
    }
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
  if (process.env.REROLL_DESKTOP_DISABLE_UPDATE_CHECK !== '1') {
    startupUpdateTimer = setTimeout(() => {
      startupUpdateTimer = null;
      runUpdateCheck({interactive: false, promptOnAvailable: true}).catch(() => {});
    }, 4000);
    startupUpdateTimer.unref?.();
  }
}
