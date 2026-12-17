const {contextBridge, ipcRenderer} = require('electron');

const invoke = (action, ...args) => ipcRenderer.invoke('reroll-desktop:' + action, ...args);
const updateAction = action => (...args) => args.length
  ? Promise.reject(new Error('Desktop action denied')) : invoke(action);

contextBridge.exposeInMainWorld('rerollDesktop', Object.freeze({
  get_desktop_state: () => invoke('get_desktop_state'),
  save_desktop_config: update => invoke('save_desktop_config', update),
  pick_workspace_directory: () => invoke('pick_workspace_directory'),
  start_host: () => invoke('start_host'),
  stop_host: () => invoke('stop_host'),
  get_local_lan_ips: () => invoke('get_local_lan_ips'),
  scan_lan_hosts: () => invoke('scan_lan_hosts'),
  bind_member: data => invoke('bind_member', data),
  resume_member: () => invoke('resume_member'),
  show_team_picker: () => invoke('show_team_picker'),
  show_desktop_settings: () => invoke('show_desktop_settings'),
  check_for_updates: updateAction('check_for_updates'),
  download_update: updateAction('download_update'),
  cancel_update: updateAction('cancel_update'),
  install_update: updateAction('install_update'),
  repair_host: updateAction('repair_host'),
  skip_startup_check: updateAction('skip_startup_check'),
}));
