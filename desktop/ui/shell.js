const copy = {
  zh: {
    chooseRole: '选择使用方式',
    hostRole: '主机版（设计组长）',
    memberRole: '成员版（设计组员）',
    hostDescription: '在这台电脑运行 Reroll，让组员通过局域网连接。',
    memberDescription: '连接设计组的主机，登录后进入画布。',
    settings: '桌面设置',
    hostSettings: '设置主机',
    teamName: '组名',
    workspace: '工作区目录（可选）',
    noFolder: '未选择',
    chooseFolder: '选择目录',
    clear: '清除',
    keepRunning: '关闭窗口后继续运行',
    autoStart: '开机自动启动 Reroll',
    startHost: '启动主机并进入画布',
    openCanvas: '进入画布',
    save: '保存设置',
    saved: '设置已保存',
    hostService: '主机服务',
    port: '端口',
    lanAddress: '局域网地址',
    windowsHint: '如果 Windows 防火墙弹出提示，请允许 Reroll 通过专用网络。',
    stopHost: '停止服务',
    stopped: '已停止',
    starting: '正在启动',
    restarting: '正在重启',
    running: '运行中',
    failed: '启动失败',
    waitingHost: '正在核验主机并打开画布…',
    stopping: '正在停止主机服务…',
    announcing: '广播中',
    inactive: '未广播',
    changeToHost: '更换为主机版',
    changeToMember: '更换为成员版',
    chooseTeam: '选择设计组',
    refresh: '刷新',
    version: '版本',
    hostname: '主机名',
    channel: '发现通道',
    connect: '连接',
    connectTo: '连接',
    connectingHost: '正在核验主机…',
    searching: '正在搜索局域网中的设计组…',
    noTeams: '暂未发现在线设计组',
    manual: '手动输入局域网地址（应急兜底）',
    connecting: '正在连接',
    waiting: '等待设计组上线',
    waitNote: '主机上线后将自动进入画布。',
    switchTeam: '切换其他设计组',
    returnToTeam: '连接已绑定的设计组',
    unbound: '尚未绑定设计组',
    retry: '重试',
    unreachable: '无法连接到 Reroll 主机，请检查地址和网络后重试。',
    wrongTeam: '这个地址指向其他设计组，请重新选择。',
    invalidAddress: '请输入 HTTP 或 HTTPS 局域网地址。',
    invalidName: '请输入组名，最多 200 字节（约 66 个汉字）。',
    localLaunchError: '无法打开 Reroll 桌面设置。',
    connectionPolicy: '请输入局域网 IPv4 地址和端口。',
    checkUpdates: '检查更新',
    checkingUpdates: '正在检查更新…',
    upToDate: '已是最新版本',
    noRelease: '暂未发布更新',
    updateCheckFailed: '检查更新失败',
    updateRateLimited: 'GitHub 访问频率受限',
    updateAvailable: '发现新版本',
    openReleasePage: '前往下载',
    openReleases: '打开发布页',
  },
  en: {
    chooseRole: 'Choose your edition',
    hostRole: 'Host edition (team lead)',
    memberRole: 'Member edition (team member)',
    hostDescription: 'Run Reroll on this computer so your team can connect over the local network.',
    memberDescription: 'Connect to your team’s host and sign in to the canvas.',
    settings: 'Desktop settings',
    hostSettings: 'Set up a host',
    teamName: 'Team name',
    workspace: 'Workspace folder (optional)',
    noFolder: 'No folder selected',
    chooseFolder: 'Choose folder',
    clear: 'Clear',
    keepRunning: 'Keep running when the window closes',
    autoStart: 'Launch Reroll at login',
    startHost: 'Start host and open canvas',
    openCanvas: 'Open canvas',
    save: 'Save settings',
    saved: 'Settings saved',
    hostService: 'Host service',
    port: 'Port',
    lanAddress: 'Local network address',
    windowsHint: 'If Windows Firewall prompts you, allow Reroll on private networks.',
    stopHost: 'Stop service',
    stopped: 'Stopped',
    starting: 'Starting',
    restarting: 'Restarting',
    running: 'Running',
    failed: 'Couldn’t start',
    waitingHost: 'Checking the host and opening the canvas…',
    stopping: 'Stopping the host service…',
    announcing: 'Announcing',
    inactive: 'Inactive',
    changeToHost: 'Switch to host edition',
    changeToMember: 'Switch to member edition',
    chooseTeam: 'Choose a design team',
    refresh: 'Refresh',
    version: 'Version',
    hostname: 'Host name',
    channel: 'Discovery',
    connect: 'Connect',
    connectTo: 'Connect to',
    connectingHost: 'Checking the host…',
    searching: 'Searching for teams on the local network…',
    noTeams: 'No teams online yet',
    manual: 'Enter a local network address manually',
    connecting: 'Connecting',
    waiting: 'Waiting for your team',
    waitNote: 'The canvas opens automatically when the host is online.',
    switchTeam: 'Switch design teams',
    returnToTeam: 'Connect to your team',
    unbound: 'No team linked',
    retry: 'Retry',
    unreachable: 'Couldn’t reach the Reroll host. Check the address and network, then try again.',
    wrongTeam: 'This address belongs to another team. Choose a different host.',
    invalidAddress: 'Enter an HTTP or HTTPS address on the local network.',
    invalidName: 'Enter a team name of up to 200 bytes.',
    localLaunchError: 'Couldn’t load Reroll desktop settings.',
    connectionPolicy: 'Enter a local IPv4 address and port.',
    checkUpdates: 'Check for updates',
    checkingUpdates: 'Checking for updates…',
    upToDate: 'Up to date',
    noRelease: 'No release yet',
    updateCheckFailed: 'Update check failed',
    updateRateLimited: 'GitHub rate limit reached',
    updateAvailable: 'Update available',
    openReleasePage: 'Download update',
    openReleases: 'Open Releases',
  },
};

const $ = id => document.getElementById(id);
const invoke = (name, args) => args === undefined
  ? window.rerollDesktop[name]() : window.rerollDesktop[name](args);
let snapshot;
let snapshotRequested = 0;
let snapshotApplied = 0;
let rendered = '';
let draft;
let busy = '';
let launching = false;
let notice = '';
let issue = '';
let lanIps = [];
let hosts = [];
let scanningUntil = 0;
let nextScanAt = 0;
let nextIpsAt = 0;
const t = key => copy[snapshot?.config.language || 'zh'][key];
const text = (id, value) => {
  const node = $(id);
  const content = String(value ?? '');
  if (node.textContent !== content) node.textContent = content;
};
const listen = (id, handler, event = 'click') => $(id)?.addEventListener(event, handler);
const visible = (id, show) => { if ($(id)) $(id).hidden = !show; };

function friendly(error) {
  const message = String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
  if (message === 'Could not reach the Reroll host') return t('unreachable');
  if (message === 'The host belongs to a different team') return t('wrongTeam');
  if (message === 'Enter an HTTP or HTTPS server origin') return t('connectionPolicy');
  return message;
}

function connectionAddress(value) {
  const address = value.trim();
  return /^(?:\[[\da-f:.]+\]|[a-z\d.-]+)(?::\d+)?\/?$/i.test(address) ? `http://${address}` : address;
}

function page() {
  const {screen, config} = snapshot;
  if (screen === 'settings') {
    return config.role === 'member' ? 'member-settings' : config.role === 'host' ? 'host' : 'roles';
  }
  return screen === 'connecting' || screen === 'waiting' ? 'waiting' : screen;
}

function render() {
  const {config, screen, version} = snapshot;
  const english = config.language === 'en';
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  $('language').lang = english ? 'zh-CN' : 'en';
  $('language').textContent = english ? '中文' : 'English';
  $('language').ariaLabel = english ? '切换到简体中文' : 'Switch to English';
  text('settings', t('settings'));
  text('version', version);
  visible('settings', !['roles', 'settings', 'canvas'].includes(screen));
  renderUpdateFooter();
  if (screen === 'canvas') {
    launching = false;
    rendered = '';
    return;
  }
  const template = page();
  const key = `${template}:${screen === 'settings'}:${config.language}`;
  if (key !== rendered) {
    const firstRender = rendered === '';
    rendered = key;
    $('screen').replaceChildren($(template).content.cloneNode(true));
    $('screen').dataset.screen = template;
    $('screen').ariaBusy = 'false';
    for (const node of $('screen').querySelectorAll('[data-text]')) node.textContent = t(node.dataset.text);
    bind(template);
    if (!firstRender) $('screen').querySelector('h1')?.focus({preventScroll: true});
  }
  if (template === 'host') updateHost();
  if (template === 'teams') updateTeams();
  if (template === 'waiting') updateWait();
  if (template === 'member-settings') {
    text('member-team', config.member.bound_team_name || t('unbound'));
    text('member-endpoint', config.member.last_known_url || '');
    visible('member-endpoint', Boolean(config.member.last_known_url));
    visible('resume-member', Boolean(config.member.bound_team_id));
  }
  const alert = $('screen').querySelector('.error');
  alert.textContent = issue || snapshot.error || '';
  alert.hidden = !alert.textContent;
  $('language').disabled = Boolean(busy);
}

function setDisabled(id, value) {
  if ($(id)) $(id).disabled = value;
}

function renderUpdateFooter() {
  const update = snapshot?.update;
  const checking = busy === 'updates' || update?.status === 'checking';
  const available = update?.status === 'available' && Boolean(update.latestVersion);
  const failed = update?.status === 'error';
  const noRelease = update?.status === 'no-release';
  const upToDate = update?.status === 'up-to-date';
  let statusText = '';
  if (checking) statusText = t('checkingUpdates');
  else if (available) statusText = `${t('updateAvailable')} ${update.latestVersion}`;
  else if (upToDate) statusText = t('upToDate');
  else if (noRelease) statusText = t('noRelease');
  else if (failed) statusText = update.errorCode === 'RATE_LIMITED' ? t('updateRateLimited') : t('updateCheckFailed');
  text('update-status', statusText);
  $('update-status').dataset.state = available ? 'available' : failed ? 'error' : '';
  visible('update-status', Boolean(statusText));
  text('check-updates', t('checkUpdates'));
  setDisabled('check-updates', Boolean(busy) || checking);
  const showLink = available || failed || noRelease;
  text('download-update', available ? t('openReleasePage') : t('openReleases'));
  visible('download-update', showLink);
  setDisabled('download-update', Boolean(busy));
}

function updateHost() {
  const {host, platform, discovery, screen, error} = snapshot;
  if (host.phase === 'failed' || error) launching = false;
  if (screen === 'settings') text('screen-title', t('settings'));
  const folder = draft.workspace_dir?.split(/[\\/]/).filter(Boolean).at(-1);
  text('workspace-path', folder || draft.workspace_dir || t('noFolder'));
  $('workspace-path').title = draft.workspace_dir || '';
  visible('clear-folder', Boolean(draft.workspace_dir));
  visible('windows-hint', platform === 'windows');
  visible('save-host', screen === 'settings');
  visible('stop-host', ['running', 'starting', 'restarting'].includes(host.phase));
  const opening = launching || busy === 'starting';
  text('start-host', opening ? t('starting') : host.host ? t('openCanvas') : t('startHost'));
  for (const id of ['start-host', 'team-name', 'choose-folder', 'clear-folder', 'keep-running', 'launch-at-login', 'save-host', 'host-to-member', 'stop-host']) {
    setDisabled(id, Boolean(busy) || (opening && id !== 'stop-host'));
  }
  text('service-state', t(host.phase));
  $('service-state').dataset.phase = host.phase;
  text('port', host.host?.port ?? '–');
  text('lan-address', host.host?.port && lanIps.length ? lanIps.map(ip => `http://${ip}:${host.host.port}/`).join('\n') : '–');
  text('mdns-state', t(discovery.mdns ? 'announcing' : 'inactive'));
  text('udp-state', t(discovery.udp ? 'announcing' : 'inactive'));
  text('host-progress', busy === 'stopping' ? t('stopping') : opening ? t('waitingHost') : notice);
  visible('host-progress', Boolean($('host-progress').textContent));
}

function updateTeams() {
  visible('resume-from-picker', Boolean(snapshot.config.member.bound_team_id));
  setDisabled('refresh', Boolean(busy));
  visible('team-status', !hosts.length || busy === 'binding');
  const status = busy === 'binding' ? t('connectingHost') : t(Date.now() < scanningUntil ? 'searching' : 'noTeams');
  if ($('team-status').textContent !== status) text('team-status', status);

  const list = $('team-cards');
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const remaining = new Map([...list.children].map(item => [item.firstElementChild.dataset.team, item]));
  for (const host of hosts) {
    let item = remaining.get(host.team_id);
    if (!item) {
      item = $('team-card').content.firstElementChild.cloneNode(true);
      const card = item.firstElementChild;
      card.dataset.team = host.team_id;
      card.querySelector('.team-description').id = `team-description-${host.team_id}`;
      card.setAttribute('aria-describedby', `team-description-${host.team_id}`);
      list.append(item);
    }
    updateTeamCard(item.firstElementChild, host);
    remaining.delete(host.team_id);
  }
  for (const item of remaining.values()) item.remove();
  visible('team-cards', Boolean(hosts.length));
  if (focused && !list.contains(focused)) {
    const fallback = list.querySelector('button') || $('screen').querySelector('#refresh:not(:disabled), summary');
    fallback.focus({preventScroll: true});
  }
  $('manual-form').querySelector('button').disabled = Boolean(busy);
}

function updateTeamCard(card, host) {
  const team = host.team_name || host.host_name;
  const channels = host.sources.map(source => source === 'mdns' ? 'mDNS' : 'UDP').join(' · ');
  for (const [className, value] of [
    ['team-name', team],
    ['team-host', host.host_name],
    ['team-version', host.app_version],
    ['team-channels', channels],
    ['team-description', `${t('hostname')} ${host.host_name}. ${t('version')} ${host.app_version}. ${t('channel')} ${channels}`],
  ]) {
    const element = card.querySelector(`.${className}`);
    if (element.textContent !== value) element.textContent = value;
  }
  const label = `${t('connectTo')} ${team}`;
  const unavailable = String(Boolean(busy));
  if (card.getAttribute('aria-label') !== label) card.setAttribute('aria-label', label);
  if (card.getAttribute('aria-disabled') !== unavailable) card.setAttribute('aria-disabled', unavailable);
}

function updateWait() {
  const connecting = snapshot.screen === 'connecting';
  const name = snapshot.config.member.bound_team_name;
  text('wait-title', name || t(connecting ? 'connecting' : 'waiting'));
  text('wait-status', connecting ? t('connectingHost') : t('waitNote'));
  visible('retry-member', Boolean(snapshot.error));
}

function bind(template) {
  if (template === 'roles') {
    listen('choose-host', () => chooseRole('host'));
    listen('choose-member', () => chooseRole('member'));
  } else if (template === 'host') {
    $('screen').querySelector('h1').id = 'screen-title';
    draft ||= {...snapshot.config.host};
    $('team-name').value = draft.team_name;
    $('keep-running').checked = draft.minimize_to_tray;
    $('launch-at-login').checked = draft.auto_start;
    listen('team-name', event => {
      draft.team_name = event.target.value;
      event.target.setCustomValidity('');
    }, 'input');
    listen('keep-running', event => { draft.minimize_to_tray = event.target.checked; }, 'change');
    listen('launch-at-login', event => { draft.auto_start = event.target.checked; }, 'change');
    listen('choose-folder', () => act('folder', async () => {
      const folder = await invoke('pick_workspace_directory');
      if (folder) draft.workspace_dir = folder;
    }));
    listen('clear-folder', () => { draft.workspace_dir = null; render(); });
    listen('host-form', event => { event.preventDefault(); saveHost(true); }, 'submit');
    listen('save-host', () => saveHost(false));
    listen('stop-host', () => act('stopping', async () => {
      launching = false;
      await invoke('stop_host');
    }));
    listen('host-to-member', () => chooseRole('member'));
  } else if (template === 'teams') {
    scanningUntil = Date.now() + 2800;
    nextScanAt = 0;
    listen('team-cards', event => {
      const card = event.target.closest('button[data-team]');
      if (!card || busy) return;
      const host = hosts.find(host => host.team_id === card.dataset.team);
      if (host) bindTeam(`http://${host.ip}:${host.port}/`, host.team_id);
    });
    listen('refresh', () => act('refresh', async () => {
      scanningUntil = Date.now() + 2800;
      hosts = await invoke('scan_lan_hosts');
    }));
    listen('manual-form', event => { event.preventDefault(); bindTeam(connectionAddress($('manual-url').value), null); }, 'submit');
    listen('resume-from-picker', () => act('resume', () => invoke('resume_member')));
    listen('teams-to-host', () => chooseRole('host'));
  } else if (template === 'waiting') {
    listen('other-team', () => act('teams', () => invoke('show_team_picker')));
    listen('retry-member', () => act('resume', () => invoke('resume_member')));
    listen('wait-to-host', () => chooseRole('host'));
  } else if (template === 'member-settings') {
    listen('settings-teams', () => act('teams', () => invoke('show_team_picker')));
    listen('resume-member', () => act('resume', () => invoke('resume_member')));
    listen('settings-to-host', () => chooseRole('host'));
  }
}

function chooseRole(role) {
  return act('role', async () => {
    await invoke('save_desktop_config', {role});
    draft = undefined;
    launching = false;
    hosts = [];
  });
}

function saveHost(start) {
  const name = draft.team_name.trim();
  const input = $('team-name');
  if (!name || new TextEncoder().encode(name).length > 200) {
    input.setCustomValidity(t('invalidName'));
    input.reportValidity();
    return;
  }
  return act(start ? 'starting' : 'saving', async () => {
    const {workspace_dir, minimize_to_tray, auto_start} = draft;
    const host = {team_name: name, workspace_dir, minimize_to_tray, auto_start};
    await invoke('save_desktop_config', {host});
    if (start) {
      launching = true;
      await invoke('start_host');
    } else {
      notice = t('saved');
    }
  });
}

function bindTeam(baseUrl, expectedTeamId) {
  return act('binding', () => invoke('bind_member', {baseUrl, expectedTeamId}));
}

async function act(operation, work) {
  if (busy) return;
  busy = operation;
  issue = '';
  notice = '';
  render();
  try {
    await work();
  } catch (error) {
    if (operation === 'starting') launching = false;
    issue = friendly(error);
  } finally {
    await refreshSnapshot();
    busy = '';
    if (snapshot) render();
  }
}

async function refreshSnapshot() {
  const revision = ++snapshotRequested;
  try {
    const next = await invoke('get_desktop_state');
    if (revision < snapshotApplied) return;
    snapshotApplied = revision;
    snapshot = next;
    render();
  } catch (error) {
    if (revision < snapshotApplied) return;
    if (!snapshot) {
      const heading = $('screen').querySelector('h1');
      heading.textContent = t('localLaunchError');
      let retry = $('reload-shell');
      if (!retry) {
        retry = document.createElement('button');
        retry.id = 'reload-shell';
        retry.className = 'secondary';
        retry.textContent = t('retry');
        retry.addEventListener('click', refreshSnapshot);
        $('screen').append(retry);
      }
    } else {
      issue = friendly(error);
      render();
    }
  }
}

listen('settings', () => act('settings', () => invoke('show_desktop_settings')));
listen('language', () => act('language', () => invoke('save_desktop_config', {
  language: snapshot.config.language === 'en' ? 'zh' : 'en',
})));
listen('check-updates', () => act('updates', () => invoke('check_for_updates')));
listen('download-update', () => act('release-page', () => invoke('open_release_page')));
async function poll() {
  await refreshSnapshot();
  const now = Date.now();
  try {
    if (snapshot && page() === 'teams' && !busy && now >= nextScanAt) {
      nextScanAt = now + 1600;
      hosts = await invoke('scan_lan_hosts');
      if (page() === 'teams') render();
    }
    if (snapshot && page() === 'host' && now >= nextIpsAt) {
      nextIpsAt = now + 4000;
      lanIps = await invoke('get_local_lan_ips');
      if (page() === 'host') render();
    }
  } catch (error) {
    issue = friendly(error);
    render();
  }
  window.setTimeout(poll, 650);
}

poll();
