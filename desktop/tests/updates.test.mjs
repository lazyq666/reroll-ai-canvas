import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {releaseSequence} from '../electron/config.mjs';
import {TRUSTED_UPDATE_PUBLIC_KEYS, trustedUpdateKeys} from '../electron/update-keys.mjs';
import {
  DEFAULT_UPDATE_REPO, checkForDesktopUpdate, desktopTarget, installedRelease, installerChannel, installerCommand,
  publicUpdateState, resolveUpdateRepo, summarizeReleaseNotes, verifyRelease,
} from '../electron/updates.mjs';

const mac = desktopTarget('darwin', 'arm64');
const windows = desktopTarget('win32', 'x64');
const hash = 'a'.repeat(64);
const current = {
  schema_version: 1, product: 'reroll-desktop', version: '2026.12.14.1', release_sequence: 2026121401,
  target: mac, shell_hash: hash, runtime_compat_hash: hash, protocol_version: 1,
};
const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const pem = publicKey.export({type: 'spki', format: 'pem'});
const env = {NODE_ENV: 'test', REROLL_DESKTOP_UPDATE_PUBLIC_KEY_JSON: JSON.stringify({'test-one': pem, 'test-two': pem})};
const keys = trustedUpdateKeys(false, env);
const context = {keys, current, channel: 'dmg'};

function manifest(version = '2026.12.14.2') {
  const asset = name => ({name, size: 5, sha256: hash});
  return {
    schema_version: 1, product: 'reroll-desktop', channel: 'stable', version,
    release_sequence: releaseSequence(version), tag: 'desktop-v' + version,
    published_at: '2026-12-14T08:30:01Z', notes: '## Highlights\n- Added [updates](https://example.com)',
    compat: {
      protocol_min: 1, protocol_max: 1,
      runtime_compat_hash: {[mac]: hash, [windows]: hash},
      shell_hash: {[mac]: hash, [windows]: hash},
    },
    installers: {
      [mac]: {dmg: asset(`Reroll_${version}_aarch64.dmg`), app_archive: asset('Reroll.app.tar.gz')},
      [windows]: {nsis: asset(`Reroll_${version}_x64-setup.exe`), msi: asset(`Reroll_${version}_x64.msi`)},
    },
  };
}

function proof(data = manifest(), overrides = {}, bytes = Buffer.from(JSON.stringify(data) + '\n')) {
  const signature = Buffer.from(JSON.stringify({
    schema_version: 1, algorithm: 'ed25519', key_id: 'test-one',
    signature_base64: sign(null, bytes, privateKey).toString('base64'), ...overrides,
  }));
  return {bytes, signature, tag: data.tag};
}

test('release sequence accepts only real dates, years 2000–2255 and unpadded revisions 1–99', () => {
  assert.equal(releaseSequence('2026.12.14.2'), 2026121402);
  assert.equal(releaseSequence('2000.02.29.1'), 2000022901);
  assert.equal(releaseSequence('2255.12.31.99'), 2255123199);
  for (const bad of ['1999.01.01.1', '2256.01.01.1', '2026.02.29.1', '2026.09.31.1', '2026.01.00.1',
    '2026.01.01.0', '2026.01.01.01', '2026.01.01.100', '2026.13.01.1', '2026.1.1.1', '26.12.1401',
    '2026.12.14.1-beta', 'desktop-v2026.12.14.1', '2026.12.14.1 ', '2026.12.14.1\n', null, [], 4]) {
    assert.equal(releaseSequence(bad), null, String(bad));
  }
});

test('a packaged app requires the embedded compat file and matching VERSION even with valid source metadata', t => {
  const source = mkdtempSync(path.join(tmpdir(), 'reroll-version-'));
  t.after(() => rmSync(source, {recursive: true, force: true}));
  const bundle = path.join(source, 'backend-runtime');
  mkdirSync(bundle);
  const options = {resources: source, source, platform: 'darwin', arch: 'arm64', packaged: true};
  writeFileSync(path.join(source, 'VERSION'), current.version + '\n');
  assert.equal(installedRelease({...options, packaged: false}).version, current.version);
  assert.throws(() => installedRelease(options), {code: 'INVALID_VERSION'});
  writeFileSync(path.join(bundle, 'VERSION'), current.version);
  assert.throws(() => installedRelease(options), {code: 'INVALID_VERSION'});
  const filename = path.join(bundle, '.reroll-desktop-compat.json');
  for (const patch of [{product: 'other'}, {schema_version: '1'}, {target: windows}, {shell_hash: '-'},
    {protocol_version: 2}, {version: '2026.12.14.2'}, {release_sequence: 2026121402}, {runtime_compat_hash: null}]) {
    writeFileSync(filename, JSON.stringify({...current, ...patch}));
    assert.throws(() => installedRelease(options), {code: 'INVALID_VERSION'});
  }
  writeFileSync(filename, JSON.stringify(current));
  assert.deepEqual(installedRelease(options), current);
  for (const value of ['26.12.1401', '2026.12.14.2', '', null]) {
    if (value === null) rmSync(path.join(bundle, 'VERSION'));
    else writeFileSync(path.join(bundle, 'VERSION'), value);
    assert.throws(() => installedRelease(options), {code: 'INVALID_VERSION'});
  }
});

test('Ed25519 verifies the original bytes, rotates by key ID and ignores injected keys in production', () => {
  assert.equal(trustedUpdateKeys(true, env), TRUSTED_UPDATE_PUBLIC_KEYS);
  assert.equal(trustedUpdateKeys(false, {...env, NODE_ENV: 'production'}), TRUSTED_UPDATE_PUBLIC_KEYS);
  assert.equal(trustedUpdateKeys(false, {...env, REROLL_DESKTOP_UPDATE_PUBLIC_KEY_JSON: '{'}), TRUSTED_UPDATE_PUBLIC_KEYS);
  const signed = proof();
  assert.equal(verifyRelease(signed, context).status, 'available');
  assert.equal(verifyRelease(proof(manifest(), {key_id: 'test-two'}), context).status, 'available');
  assert.throws(() => verifyRelease(proof(manifest(), {key_id: 'prod-2026-12'}), {...context, keys: undefined}), {code: 'INVALID_SIGNATURE'});
  assert.throws(() => verifyRelease(proof(manifest(), {key_id: 'reserved-slot'}), {...context, keys: {'reserved-slot': null}}), {code: 'UNKNOWN_KEY'});
  assert.throws(() => verifyRelease({...signed, bytes: signed.bytes.subarray(0, -1)}, context), {code: 'INVALID_SIGNATURE'});
  assert.throws(() => verifyRelease(proof(manifest(), {}, Buffer.concat([Buffer.from('\uFEFF'), signed.bytes])), context),
    {code: 'INVALID_MANIFEST'});
  for (const patch of [{schema_version: 2}, {algorithm: 'none'}, {key_id: '__proto__'}, {key_id: 'missing'}, {extra: 1},
    {signature_base64: '***'}, {signature_base64: Buffer.alloc(64).toString('base64')}]) {
    assert.throws(() => verifyRelease(proof(manifest(), patch), context));
  }
});

test('rejects a correctly signed downgrade, swapped packages, rollback of a known release and unsupported schemas', () => {
  const same = manifest(current.version);
  assert.equal(verifyRelease(proof(same), context).status, 'up-to-date');
  same.compat.shell_hash[mac] = 'f'.repeat(64);
  assert.throws(() => verifyRelease(proof(same), context), {code: 'REPACKAGED'});
  assert.throws(() => verifyRelease(proof(manifest('2026.12.13.9')), context), {code: 'DOWNGRADE'});
  const pin = verifyRelease(proof(), context).verified;
  assert.throws(() => verifyRelease(proof(manifest(current.version)), {...context, pin}), {code: 'DOWNGRADE'});
  const swapped = manifest();
  swapped.installers[mac].dmg.sha256 = '1'.repeat(64);
  assert.throws(() => verifyRelease(proof(swapped), {...context, pin}), {code: 'REPACKAGED'});
  for (const invalidate of [
    m => { m.schema_version = 2; }, m => { m.product = 'wrong'; }, m => { m.channel = 'preview'; },
    m => { m.version = '2026.02.30.1'; }, m => { m.release_sequence++; }, m => { m.tag = 'desktop-v2026.12.14.3'; },
    m => { m.compat.protocol_min = 2; }, m => { m.compat.protocol_max = '1'; }, m => { m.compat.protocol_max = 2; },
    m => { m.notes = {}; }, m => { m.installers[mac].extra = {}; },
    m => { delete m.compat.runtime_compat_hash[mac]; }, m => { m.compat.shell_hash[windows] = 'x'.repeat(64); },
    m => { m.published_at = '2026-02-30T12:00:00Z'; }, m => { delete m.installers[mac].app_archive; },
    m => { m.installers[mac].dmg.name = '../bad.dmg'; }, m => { m.installers[windows].nsis.name = 'other.exe'; },
    m => { m.installers[windows].msi.size = 0; }, m => { m.installers[mac].dmg.size = 2 ** 33; },
    m => { m.installers[mac].dmg.sha256 = 'bad'; },
  ]) {
    const data = manifest();
    invalidate(data);
    assert.throws(() => verifyRelease(proof(data), context), undefined, String(invalidate));
  }
  const next = manifest('2026.12.14.3');
  next.app_bundles = {};
  next.compat.runtime_compat_hash[mac] = '3'.repeat(64);
  assert.equal(verifyRelease(proof(next), {...context, pin}).status, 'available');
});

test('selects the registered installer only and builds a direct MSI /i command', async () => {
  assert.throws(() => desktopTarget('darwin', 'x64'), {code: 'UNSUPPORTED_PLATFORM'});
  assert.throws(() => desktopTarget('win32', 'arm64'), {code: 'UNSUPPORTED_PLATFORM'});
  assert.throws(() => desktopTarget('linux', 'x64'), {code: 'UNSUPPORTED_PLATFORM'});
  assert.equal(await installerChannel(mac), 'dmg');
  for (const stdout of ['nsis', 'msi']) {
    const channel = await installerChannel(windows, async (command, args) => {
      assert.ok(path.win32.isAbsolute(command));
      assert.match(args.at(-1), /ComponentPath/);
      return {stdout: stdout + '\r\n'};
    });
    const {asset} = verifyRelease(proof(), {...context, channel, current: {...current, target: windows}});
    assert.equal(asset.name, manifest().installers[windows][stdout].name);
    const [command, args] = installerCommand(asset.name, channel);
    assert.deepEqual(args, stdout === 'msi' ? ['/i', asset.name] : []);
    assert.ok(stdout === 'msi' ? command.endsWith('msiexec.exe') : command === asset.name);
    assert.throws(() => installerCommand(asset.name, stdout === 'msi' ? 'nsis' : 'msi'), {code: 'UNKNOWN_CHANNEL'});
  }
  for (const stdout of ['', 'other', 'nsis\r\nmsi', 'nsis\nnsis']) {
    await assert.rejects(installerChannel(windows, async () => ({stdout})), {code: 'UNKNOWN_CHANNEL'});
  }
  assert.throws(() => verifyRelease(proof(), {...context, channel: 'nsis'}), {code: 'UNKNOWN_CHANNEL'});
});

function releaseRequest(signed, mutate = () => {}, code = 200) {
  const files = new Map([['release-manifest.json', signed.bytes], ['release-manifest.json.sig', signed.signature],
    [manifest().installers[mac].dmg.name, Buffer.alloc(5)]]);
  const release = {
    tag_name: signed.tag, body: 'unsigned notes', html_url: 'https://example.org/malicious',
    assets: [...files].map(([name, bytes]) => ({
      name, size: bytes.length,
      browser_download_url: `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/${signed.tag}/${name}`,
    })),
  };
  mutate(release);
  return async (url, {headers}, consume) => {
    const api = url.endsWith('/latest');
    if (api) assert.equal(headers.Accept, 'application/vnd.github+json');
    const bytes = api ? Buffer.from(JSON.stringify(release)) : files.get(url.split('/').at(-1));
    return consume(Object.assign(Readable.from([bytes]), {statusCode: code, headers: {}}), () => {});
  };
}

test('latest release checks require both signed files and a canonical installer without a browser fallback', async () => {
  assert.equal(resolveUpdateRepo({}), DEFAULT_UPDATE_REPO);
  assert.equal(resolveUpdateRepo({REROLL_DESKTOP_UPDATE_REPO: 'acme/reroll-fork'}), 'acme/reroll-fork');
  for (const repo of ['https://example.org', 'acme/..', '../a', 'user@host/sub']) {
    assert.equal(resolveUpdateRepo({REROLL_DESKTOP_UPDATE_REPO: repo}), DEFAULT_UPDATE_REPO);
  }
  const check = request => checkForDesktopUpdate({...context, request});
  const result = await check(releaseRequest(proof()));
  assert.equal(result.status, 'available');
  assert.equal(result.notes, 'Highlights\n- Added updates');
  assert.equal(result.latestVersion, '2026.12.14.2');
  assert.equal(result.releaseUrl, undefined);
  assert.equal(summarizeReleaseNotes('## Foo\n![img](url)\n<!-- note -->\nBar'), 'Foo\nBar');
  assert.equal((await check(releaseRequest(proof(manifest(current.version))))).status, 'up-to-date');
  assert.equal((await check(releaseRequest(proof(), undefined, 404))).status, 'no-release');
  assert.equal((await check(releaseRequest(proof(), r => { r.draft = true; }))).status, 'no-release');
  assert.equal((await check(releaseRequest(proof(), r => { r.prerelease = true; }))).status, 'no-release');
  for (const status of [403, 429]) assert.equal((await check(releaseRequest(proof(), undefined, status))).errorCode, 'RATE_LIMITED');
  assert.equal((await check(releaseRequest(proof(), undefined, 500))).errorCode, 'HTTP_STATUS');
  for (const change of [r => r.assets.shift(), r => r.assets.splice(1, 1), r => r.assets.pop(),
    r => { r.assets[2].size++; }, r => { r.assets[0].browser_download_url = 'https://example.org/evil'; },
    r => { r.assets[2].browser_download_url += '?redirect'; }, r => r.assets.push(r.assets[0]),
    r => { r.tag_name = 'v26.12.1402'; }]) {
    const failed = await check(releaseRequest(proof(), change));
    assert.equal(failed.status, 'error');
    assert.equal(failed.asset, undefined);
  }
  const publicState = publicUpdateState(result, true);
  assert.equal(publicState.action, 'download_update');
  for (const secret of ['proof', 'asset', 'url', 'signature', 'file', 'keys']) assert.equal(publicState[secret], undefined);
  assert.match(publicUpdateState({status: 'error', errorCode: 'INVALID_VERSION'}, false).message, /重新安装/);
  assert.match(publicUpdateState({status: 'waiting-host', blocking_count: 1, blocking_reasons: ['generation_runs']}, true).message,
    /1 active task \(generation\)/);
});
