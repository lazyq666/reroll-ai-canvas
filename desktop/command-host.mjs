// Run this checkout with an existing desktop team's identity, without Electron.
import {execFile, spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {hostname} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {desktopDataDirectory, isLabel, isPort, isTeamId} from './electron/config.mjs';
import {LanDiscovery} from './electron/discovery.mjs';
import {HostManager, resolveBackend} from './electron/host-manager.mjs';
import {findAvailablePort, lanInterfaces} from './electron/network.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const directory = desktopDataDirectory();
const stateDir = path.join(directory, 'host-state');
const read = file => readFileSync(path.join(directory, file), 'utf8').trim();
const args = process.argv.slice(2);

function existingHost() {
  // Never initialize a new identity, or open setup against the wrong directory.
  const config = JSON.parse(read('desktop-config.json'));
  const {team_id, preferred_port} = config.host ?? {};
  const saved = JSON.parse(read('host-state/host-identity.json'));
  const {parent_dir} = JSON.parse(read('host-state/workspace-storage.json'));
  // Only pair a member app with the host already configured on this Mac.
  const localMember = config.role === 'member' && config.member?.bound_team_id === team_id;
  if ((!localMember && config.role !== 'host') || !isTeamId(team_id) || saved.team_id !== team_id
      || !isLabel(config.host.team_name) || !config.host.team_name.trim()
      || !isPort(preferred_port) || !/^[0-9a-f]{24}$/.test(read('host-state/installation-id'))
      || !parent_dir || !path.isAbsolute(parent_dir) || !existsSync(path.join(parent_dir, 'data'))) {
    throw new Error('请先在 Reroll 桌面版确认主机和工作区。');
  }
  return config;
}

async function main() {
  if (args.some(arg => !['start', 'check', '--no-browser'].includes(arg))) {
    throw new Error('可用参数为 start、check、--no-browser。使用 --dev 启动独立开发环境。');
  }
  const config = existingHost();
  const port = config.host.preferred_port;
  const env = {...process.env, REROLL_DESKTOP_PROJECT_DIR: project};
  resolveBackend(env, undefined, false);
  const free = await findAvailablePort(port, 1).catch(() => null);
  const desktopHosting = config.role === 'host' && process.platform === 'darwin' && !env.REROLL_DESKTOP_DATA_DIR
    && spawnSync('/usr/bin/pgrep', ['-x', 'Reroll']).status === 0;
  const version = readFileSync(path.join(project, 'VERSION'), 'utf8').trim();
  console.log(`本地源码 ${version}  ·  团队主机端口 ${port}（${free ? '可用' : '已占用'}）`);
  if (args.includes('check')) return;
  if (desktopHosting) throw new Error('Reroll App 正在使用主机模式。请先退出 App 再启动命令行主机。');
  if (!free) throw new Error(`端口 ${port} 已被占用，未启动第二台主机。`);

  const discovery = new LanDiscovery();
  let opened = false;
  const manager = new HostManager({stateDir, env, packaged: false, fixedPort: true, change(state) {
    if (state.phase === 'failed') {
      console.error('主机未能正常运行，请查看', manager.log);
      process.exitCode = 1;
      void discovery.close();
    }
    if (state.phase !== 'running') return;
    const {team_id, team_name, app_version, baseUrl} = state.host.status;
    const name = hostname().split('.')[0];
    discovery.advertise({team_id, team_name, app_version, port, host_name: isLabel(name) ? name : 'Reroll'})
      .catch(() => console.warn('局域网自动发现暂不可用，可用下方地址连接。'));
    console.log(`主机已启动  ${baseUrl}`);
    for (const {ip} of lanInterfaces()) console.log(`同事可连接  http://${ip}:${port}/`);
    console.log('按 Ctrl+C 正常停止主机。');
    if (!opened && !args.includes('--no-browser')) {
      opened = true;
      execFile('/usr/bin/open', [baseUrl], error => {
        if (error) console.warn('请在浏览器中打开', baseUrl);
      });
    }
  }});
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    console.log('正在关闭团队主机…');
    await Promise.all([discovery.close(), manager.stop({waitForShutdown: true})]);
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  try {
    await discovery.start();
    // The terminal owns the server. Leave the app's saved role and binding intact.
    if (!stopping) await manager.start({role: 'host', host: config.host});
  } catch (error) {
    await stop();
    throw error;
  }
}

main().catch(error => {
  console.error(error.code === 'ENOENT' ? '未找到本机桌面版主机配置，已停止。' : error.message);
  process.exitCode = 1;
});
