import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import test from 'node:test';
import {
  DEFAULT_UPDATE_REPO,
  checkForDesktopUpdate,
  compareVersions,
  isAllowedReleaseUrl,
  parseVersion,
  releasesPageUrl,
  resolveUpdateRepo,
  selectPlatformAsset,
  summarizeReleaseNotes,
} from '../electron/updates.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}/releases/latest`;
}

test('parses and compares CalVer, SemVer, desktop-v tags and prereleases', () => {
  assert.equal(parseVersion('desktop-v2026.12.14.1')?.normalized, '2026.12.14.1');
  assert.equal(parseVersion('V0.1.2-beta.1')?.normalized, '0.1.2-beta.1');
  assert.equal(parseVersion('not-a-version'), null);
  assert.equal(compareVersions('2026.12.13.3', 'desktop-v2026.12.14.1'), -1);
  assert.equal(compareVersions('2026.12.14.1', 'desktop-v2026.12.14.1'), 0);
  assert.equal(compareVersions('2026.12.14.2', 'desktop-v2026.12.14.1'), 1);
  assert.equal(compareVersions('2026.12.14.1-beta.1', '2026.12.14.1'), -1);
  assert.equal(compareVersions('2026.12.14.1', '2026.12.14.1-beta.1'), 1);
  assert.equal(compareVersions('2026.12.14.1-alpha.1', '2026.12.14.1-beta.1'), -1);
  assert.equal(compareVersions('0.1.0', '0.1.0.0'), 0);
  assert.equal(compareVersions('bad', '2026.12.14.1'), null);
});

test('strictly restricts external release URLs to the configured GitHub repository', () => {
  assert.equal(resolveUpdateRepo({}), DEFAULT_UPDATE_REPO);
  assert.equal(resolveUpdateRepo({REROLL_DESKTOP_UPDATE_REPO: 'acme/reroll-fork'}), 'acme/reroll-fork');
  assert.equal(resolveUpdateRepo({REROLL_DESKTOP_UPDATE_REPO: 'https://evil.example/a/b'}), DEFAULT_UPDATE_REPO);

  const repo = 'lazyq666/reroll-ai-canvas';
  assert.equal(isAllowedReleaseUrl(`https://github.com/${repo}/releases`, repo), true);
  assert.equal(isAllowedReleaseUrl(`https://github.com/${repo}/releases/tag/desktop-v2026.12.14.1`, repo), true);
  assert.equal(isAllowedReleaseUrl(`https://github.com/${repo}/releases/download/desktop-v2026.12.14.1/Reroll_0.1.0_aarch64.dmg`, repo), true);
  for (const unsafe of [
    `http://github.com/${repo}/releases`,
    `https://github.com/other/repo/releases/tag/v1.0.0`,
    `https://evil.example/${repo}/releases`,
    `https://user:pass@github.com/${repo}/releases`,
    `https://github.com:8443/${repo}/releases`,
    `https://github.com/${repo}/issues/1`,
    'javascript:alert(1)',
    'file:///Applications/Reroll.app',
  ]) {
    assert.equal(isAllowedReleaseUrl(unsafe, repo), false, unsafe);
  }
});

test('selects matching platform assets and cleans release notes', () => {
  const repo = 'lazyq666/reroll-ai-canvas';
  const assets = [
    {name: 'Reroll_0.1.0_aarch64.dmg', size: 100, browser_download_url: `https://github.com/${repo}/releases/download/desktop-v2026.12.14.1/Reroll_0.1.0_aarch64.dmg`},
    {name: 'Reroll_0.1.0_x64-setup.exe', size: 200, browser_download_url: `https://github.com/${repo}/releases/download/desktop-v2026.12.14.1/Reroll_0.1.0_x64-setup.exe`},
    {name: 'evil.dmg', size: 10, browser_download_url: 'https://evil.example/evil.dmg'},
  ];
  assert.equal(selectPlatformAsset(assets, 'darwin', repo)?.name, 'Reroll_0.1.0_aarch64.dmg');
  assert.equal(selectPlatformAsset(assets, 'win32', repo)?.name, 'Reroll_0.1.0_x64-setup.exe');
  assert.equal(selectPlatformAsset([assets[2]], 'darwin', repo), null);

  const summary = summarizeReleaseNotes('## Highlights\n![img](https://example.com/a.png)\n- Added [updates](https://example.com)\n\n<!-- note -->\nLine 2');
  assert.equal(summary, 'Highlights\n- Added updates\nLine 2');
});

test('checks GitHub Releases API for available, up-to-date, no-release, rate-limited and timeout outcomes', async t => {
  const repo = 'lazyq666/reroll-ai-canvas';
  let scenario = 'available';
  const server = http.createServer((request, reply) => {
    assert.equal(request.headers.accept, 'application/vnd.github+json');
    if (scenario === 'timeout') return;
    if (scenario === '404') return reply.writeHead(404).end('{}');
    if (scenario === '403') return reply.writeHead(403).end('{}');
    if (scenario === 'draft') {
      return reply.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        tag_name: 'desktop-v2026.12.15.1', draft: true, prerelease: false,
      }));
    }
    if (scenario === 'available') {
      return reply.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        tag_name: 'desktop-v2026.12.14.1',
        html_url: `https://github.com/${repo}/releases/tag/desktop-v2026.12.14.1`,
        published_at: '2026-12-14T10:00:00Z',
        body: '## What changed\n- Faster startup',
        assets: [{
          name: 'Reroll_0.1.0_aarch64.dmg',
          size: 12345,
          browser_download_url: `https://github.com/${repo}/releases/download/desktop-v2026.12.14.1/Reroll_0.1.0_aarch64.dmg`,
        }],
      }));
    }
    if (scenario === 'untrusted-url') {
      return reply.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
        tag_name: 'desktop-v2026.12.14.1',
        html_url: 'https://phishing.example/download',
        assets: [{name: 'Reroll_0.1.0_aarch64.dmg', browser_download_url: 'https://phishing.example/bad.dmg'}],
      }));
    }
    return reply.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({
      tag_name: 'desktop-v2026.12.13.3',
      html_url: `https://github.com/${repo}/releases/tag/desktop-v2026.12.13.3`,
    }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiUrl = await listen(server);

  const available = await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl, platform: 'darwin'});
  assert.equal(available.status, 'available');
  assert.equal(available.latestVersion, '2026.12.14.1');
  assert.equal(available.releaseUrl, `https://github.com/${repo}/releases/tag/desktop-v2026.12.14.1`);
  assert.equal(available.asset?.name, 'Reroll_0.1.0_aarch64.dmg');
  assert.match(available.notes, /Faster startup/);

  scenario = 'untrusted-url';
  const sanitized = await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl, platform: 'darwin'});
  assert.equal(sanitized.status, 'available');
  assert.equal(sanitized.releaseUrl, releasesPageUrl(repo));
  assert.equal(sanitized.asset, null);

  scenario = 'up-to-date';
  const current = await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl});
  assert.equal(current.status, 'up-to-date');

  scenario = 'draft';
  assert.equal((await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl})).status, 'no-release');

  scenario = '404';
  assert.equal((await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl})).status, 'no-release');

  scenario = '403';
  const limited = await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl});
  assert.equal(limited.status, 'error');
  assert.equal(limited.errorCode, 'RATE_LIMITED');

  scenario = 'timeout';
  const timedOut = await checkForDesktopUpdate({currentVersion: '2026.12.13.3', repo, apiUrl, timeoutMs: 30});
  assert.equal(timedOut.status, 'error');
  assert.equal(timedOut.errorCode, 'TIMEOUT');
});
