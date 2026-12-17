import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {releaseSequence} from '../electron/config.mjs';
import {AppOverlayStore, parseAndVerifyAppTree, scanDirectoryTree} from '../electron/app-overlay.mjs';
import {downloadAppBundle} from '../electron/update-downloader.mjs';
import {TRUSTED_UPDATE_PUBLIC_KEYS, trustedUpdateKeys} from '../electron/update-keys.mjs';
import {
  DEFAULT_UPDATE_REPO, blockerText, checkForDesktopUpdate, desktopTarget, installedRelease, installerChannel, installerCommand,
  publicUpdateState, reconcileVerifiedRuntime, resolveUpdateRepo, saveReleaseProof, summarizeReleaseNotes, verifyRelease, verifyRuntimeProof,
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

function withBundles(data = manifest()) {
  const asset = name => ({name, size: 500, sha256: hash});
  const {version} = data;
  data.app_bundles = {
    format: 'tar.gz', tree_sha256: 'b'.repeat(64), file_count: 3, unpacked_bytes: 900,
    tree: asset(`Reroll_${version}_app-tree.json`),
    full: asset(`Reroll_${version}_app-bundle.tar.gz`),
    delta: {
      ...asset(`Reroll_${current.version}_to_${version}_app-delta.tar.gz`),
      base_version: current.version, base_release_sequence: current.release_sequence, base_tree_sha256: hash,
      changed_count: 2, deleted_count: 1,
    },
  };
  return data;
}

test('invalid signed app bundle metadata never falls through to an installer or an ignored member update', () => {
  for (const corrupt of [
    b => { b.format = 'zip'; }, b => { b.tree_sha256 = hash.toUpperCase(); }, b => { b.file_count = 0; },
    b => { b.unpacked_bytes = 128 * 1024 ** 2 + 1; }, b => { b.extra = {}; },
    b => { b.tree.size = 2 * 1024 ** 2 + 1; }, b => { b.tree.name = '../tree.json'; },
    b => { b.full.sha256 = null; }, b => { b.full.size = 64 * 1024 ** 2 + 1; },
    b => { b.full.url = 'https://example.org/'; }, b => { b.delta.base_release_sequence++; },
    b => { b.delta.base_version = '2026.12.14.2'; }, b => { b.delta.base_tree_sha256 = 'bad'; },
    b => { b.delta.changed_count = 4; }, b => { b.delta.deleted_count = -1; },
    b => { b.delta.size = 0; }, b => { b.delta.name = b.full.name; }, b => { b.delta.sha256 = []; },
  ]) {
    const data = withBundles();
    corrupt(data.app_bundles);
    for (const role of ['member', 'host']) assert.throws(() => verifyRelease(proof(data), {...context, role}), undefined, String(corrupt));
  }
});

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
    {protocol_version: 2}, {version: '2026.12.14.2'}, {release_sequence: 2026121402}, {runtime_compat_hash: null},
    {app_tree_sha256: 'bad'}]) {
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
    m => { m.compat.protocol_min = 2; }, m => { m.compat.protocol_max = '1'; }, m => { m.compat.protocol_max = 0; },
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
  assert.throws(() => verifyRelease(proof(next), {...context, pin}));
  delete next.app_bundles;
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

test('members compare the bundled shell and protocol only, hosts use the active app and quarantine', () => {
  const data = withBundles();
  const runtime = {version: '2026.12.14.2', release_sequence: 2026121402, tree_sha256: data.app_bundles.tree_sha256};
  const member = {...context, channel: null, role: 'member', runtime};
  const host = {...context, role: 'host', runtime};
  assert.equal(verifyRelease(proof(data), host).status, 'up-to-date');
  data.compat.runtime_compat_hash[mac] = 'e'.repeat(64);
  data.compat.protocol_max = 2;
  assert.equal(verifyRelease(proof(data), member).status, 'up-to-date');
  assert.equal(verifyRelease(proof(data), context).kind, 'cold-installer');
  data.compat.protocol_min = 2;
  assert.equal(verifyRelease(proof(data), {...member, channel: 'dmg'}).kind, 'cold-installer');
  data.compat.protocol_min = 1;
  data.compat.shell_hash[mac] = 'c'.repeat(64);
  assert.equal(verifyRelease(proof(data), {...member, channel: 'dmg'}).kind, 'cold-installer');
  assert.equal(verifyRelease(proof(), context).kind, 'cold-installer');
  const blocked = verifyRelease(proof(), {...context, overlayStore: {isFailedVersion: () => true}});
  assert.equal(blocked.status, 'quarantined');
  assert.equal(blocked.asset, undefined);
});

test('a saved overlay is bound to the signed tree and the embedded compat hashes on every launch', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-proof-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const data = withBundles();
  const {version, release_sequence} = data;
  const projectDir = path.join(directory, version);
  mkdirSync(projectDir);
  const content = version + '\n';
  writeFileSync(path.join(projectDir, 'VERSION'), content, {mode: 0o644});
  const sha256 = createHash('sha256').update(content).digest('hex');
  const tree_sha256 = scanDirectoryTree(projectDir).tree_sha256;
  const tree = {schema_version: 1, product: 'reroll-desktop', version, release_sequence, file_count: 1,
    tree_sha256, unpacked_bytes: content.length, files: [{path: 'VERSION', size: content.length, sha256, mode: '0644'}]};
  const bytes = JSON.stringify(tree) + '\n';
  writeFileSync(path.join(projectDir, 'app-tree.json'), bytes);
  Object.assign(data.app_bundles, {file_count: 1, unpacked_bytes: content.length, tree_sha256, delta: null});
  Object.assign(data.app_bundles.tree, {size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')});
  const runtime = {version, release_sequence, projectDir, mode: 'overlay', tree_sha256};
  const check = (ctx = context) => verifyRuntimeProof(directory, runtime, ctx);
  assert.throws(() => check());
  saveReleaseProof(directory, version, proof(data));
  assert.doesNotThrow(() => check());
  const saved = path.join(directory, 'release-' + version + '.proof');
  const record = JSON.parse(readFileSync(saved));
  writeFileSync(saved, JSON.stringify({...record, signature: record.signature + '*'}));
  assert.throws(() => check(), {code: 'INVALID_SIGNATURE'});
  saveReleaseProof(directory, version, proof(data));
  assert.throws(() => check({...context, current: {...current, shell_hash: '0'.repeat(64)}}));
  assert.throws(() => check({...context, keys: {}}));
  writeFileSync(path.join(projectDir, 'VERSION'), 'tampered');
  assert.throws(() => check());
});

test('a host scans the real active baseline before selecting an adjacent delta, full bundle or cold installer', t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'reroll-plan-'));
  t.after(() => rmSync(dataDir, {recursive: true, force: true}));
  const bundledDir = path.join(dataDir, 'backend-runtime');
  mkdirSync(bundledDir);
  writeFileSync(path.join(bundledDir, 'VERSION'), current.version);
  const data = withBundles();
  const {delta} = data.app_bundles;
  delta.base_tree_sha256 = scanDirectoryTree(bundledDir).tree_sha256;
  const overlayStore = new AppOverlayStore({dataDir, bundledDir, bundledCompat: current});
  const runtime = overlayStore.reconcileOnBoot();
  const check = () => verifyRelease(proof(data), {...context, role: 'host', runtime, overlayStore});
  assert.equal(check().kind, 'hot-delta');
  assert.equal(verifyRelease(proof(data), {...context, role: 'host', overlayStore}).kind, 'hot-delta');
  assert.equal(check().asset.name, delta.name);
  const noDeltaAsset = {...proof(data), release: {tag_name: data.tag, assets: ['tree', 'full'].map(key => {
    const {name, size} = data.app_bundles[key];
    return {name, size, browser_download_url: `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/${data.tag}/${name}`};
  })}};
  assert.equal(verifyRelease(noDeltaAsset, {...context, runtime, overlayStore}).kind, 'hot-full');
  writeFileSync(path.join(bundledDir, 'VERSION'), 'changed on disk');
  assert.equal(check().kind, 'hot-full');
  writeFileSync(path.join(bundledDir, 'VERSION'), current.version);
  data.app_bundles.delta = null;
  assert.equal(check().kind, 'hot-full');
  data.app_bundles.delta = {...delta, base_version: '2026.12.13.1', base_release_sequence: 2026121301,
    name: `Reroll_2026.12.13.1_to_${data.version}_app-delta.tar.gz`};
  assert.equal(check().kind, 'hot-full');
  data.compat.protocol_min = data.compat.protocol_max = 2;
  assert.equal(check().kind, 'cold-installer');
  data.compat.protocol_min = 1;
  data.compat.runtime_compat_hash[mac] = '9'.repeat(64);
  assert.equal(check().kind, 'cold-installer');
});

test('signed Python-built app assets survive a restart and a lost signature quarantines the writable version',
  {skip: !process.env.REROLL_DESKTOP_TEST_PYTHON}, async t => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'reroll-portable-bundle-')));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dataDir = path.join(root, 'data');
    const bundledDir = path.join(root, 'base');
    const directory = path.join(dataDir, 'updates');
    const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
    const data = manifest();
    const {version, release_sequence} = data;
    const builder = `
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import desktop_app_bundle as bundle, desktop_release_manifest as release
base, target, output = map(Path, ("base", "target", "release"))
for folder, value in ((base, sys.argv[2]), (target, sys.argv[3])):
    for name in (*bundle.backend.PROJECT_FILES, "static/keep.js", "backend/main.py", "resources/fixture"):
        file = folder / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes((value if name == "VERSION" else name).encode())
(base / "static/obsolete.js").write_bytes(b"old")
bundle.build_tree(base.resolve(), output.resolve())
prior = output.resolve() / bundle.tree_name(sys.argv[2])
bundle.build_full(target.resolve(), output.resolve())
bundle.build_delta(target.resolve(), output.resolve(), prior)
print(json.dumps(release.app_bundles(output.resolve(), sys.argv[3], prior)))`;
    data.app_bundles = JSON.parse(execFileSync(process.env.REROLL_DESKTOP_TEST_PYTHON,
      ['-I', '-B', '-c', builder, scripts, current.version, version], {cwd: root, encoding: 'utf8',
        env: {...process.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root}}));
    const store = () => new AppOverlayStore({dataDir, bundledDir, bundledCompat: current});
    const overlayStore = store();
    const runtime = reconcileVerifiedRuntime(overlayStore, directory, context);
    const signed = proof(data);
    const update = verifyRelease(signed, {...context, runtime, overlayStore});
    assert.equal(update.kind, 'hot-delta');
    const request = (url, options, consume) => {
      const bytes = readFileSync(path.join(root, 'release', path.basename(url)));
      return consume(Object.assign(Readable.from([bytes]), {statusCode: 200, headers: {}}), () => {});
    };
    for (const plan of [{...update, kind: 'hot-full', asset: update.fullAsset}, update]) {
      const staged = await downloadAppBundle({directory, request, update: plan, stage: ({bytes, archivePath, mode}) =>
        overlayStore.stageOverlay({version, release_sequence, tree: parseAndVerifyAppTree(bytes, update.meta),
          archivePath, mode, baseProjectDir: runtime.projectDir})});
      assert.equal(existsSync(path.join(staged.projectDir, 'static/obsolete.js')), false);
    }
    saveReleaseProof(directory, version, signed);
    overlayStore.beginTrial(version, release_sequence);
    overlayStore.commitTrial(version);
    assert.equal(reconcileVerifiedRuntime(store(), directory, context).version, version);
    rmSync(path.join(directory, 'release-' + version + '.proof'));
    const recovered = store();
    const fallback = reconcileVerifiedRuntime(recovered, directory, context);
    assert.equal(fallback.version, current.version);
    assert.equal(fallback.failedVersion, version);
    assert.equal(verifyRelease(signed, {...context, runtime: fallback, overlayStore: recovered}).status, 'quarantined');
    assert.equal(verifyRelease(signed, {...context, runtime: fallback, overlayStore: recovered, repair: true}).kind, 'cold-installer');
  });

test('all present app release assets must have the canonical GitHub URL and signed size', async () => {
  const data = withBundles();
  const assets = ['tree', 'full', 'delta'].map(key => data.app_bundles[key]);
  function request(change) {
    return releaseRequest(proof(data), release => {
      for (const {name, size} of assets) release.assets.push({
        name, size, browser_download_url: `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/${data.tag}/${name}`,
      });
      change(release.assets);
    });
  }
  const check = change => checkForDesktopUpdate({...context, request: request(change), role: 'member'});
  assert.equal((await check(a => a.pop())).status, 'up-to-date');
  for (const change of [a => { a.at(-1).browser_download_url += '?x'; }, a => { a.at(-2).size++; },
    a => { a.at(-3).browser_download_url = 'https://example.org/tree'; }, a => a.push(a.at(-1)), a => a.splice(-2, 1)]) {
    assert.equal((await check(change)).errorCode, 'INVALID_ASSET');
  }
});

test('public update states distinguish restart, rollback, repair and native installation without exposing metadata', () => {
  const source = {kind: 'hot-full', status: 'ready', latestVersion: '2026.12.14.2', meta: {}, file: 'private', proof: {}};
  assert.equal(publicUpdateState(source, false).button, '更新并重启主机');
  assert.equal(publicUpdateState({...source, kind: 'hot-delta'}, true).button, 'Update and restart host');
  assert.equal(publicUpdateState({...source, kind: 'cold-installer', asset: {channel: 'dmg'}}, false).button, '打开安装包');
  assert.equal(publicUpdateState({...source, kind: 'cold-installer'}, true).button, 'Quit and install');
  for (const english of [true, false]) {
    for (const status of ['saving', 'trial', 'rolling-back', 'verifying']) {
      const state = publicUpdateState({...source, status}, english);
      assert.ok(state.busy && state.message);
      assert.equal(state.meta, undefined);
      assert.equal(state.proof, undefined);
    }
    assert.equal(publicUpdateState({...source, status: 'repair-required'}, english).action, 'repair_host');
    assert.equal(publicUpdateState({...source, status: 'rolled-back'}, english).action, undefined);
    assert.equal(publicUpdateState({...source, status: 'quarantined'}, english).action, undefined);
  }
  const busy = publicUpdateState({...source, status: 'install-failed', errorCode: 'HOST_TIMEOUT',
    blocking_count: 5, blocking_reasons: ['generation_runs', 'matting_jobs', 'workspace_move', 'websocket_writes']}, false);
  assert.match(busy.message, /5.*生成.*抠图.*工作区.*写入/);
  assert.match(publicUpdateState({...source, status: 'install-failed', errorCode: 'HOST_WORKSPACE_BUSY'}, false).message, /工作区/);
  assert.match(publicUpdateState({...source, status: 'install-failed', errorCode: 'HOST_WORKSPACE_BUSY'}, true).message, /workspace move/i);
  assert.equal(blockerText(['generation_runs', 'matting_jobs'], (zh, en) => en), 'generation, matting');
});

test('app downloads never resume, reject damaged deltas, and only use the full fallback if missing', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-app-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const signed = withBundles().app_bundles;
  const asset = (record, body) => ({
    ...record, sha256: createHash('sha256').update(body).digest('hex'), size: body.length, url: record.name,
  });
  const delta = asset(signed.delta, 'delta');
  const full = asset(signed.full, 'full');
  const update = {kind: 'hot-delta', asset: delta, fullAsset: full, treeAsset: asset(signed.tree, 'tree')};
  const calls = [];
  let mode = 'damaged';
  const request = (url, {headers}, consume) => {
    calls.push(url);
    assert.equal(headers.Range, undefined);
    const data = url === full.url ? 'full' : url === delta.url ? (mode === 'damaged' ? 'wrong' : 'delta') : 'tree';
    const statusCode = url === delta.url && mode === 'missing' ? 404 : 200;
    return consume(Object.assign(Readable.from([Buffer.from(data)]), {statusCode, headers: {}}), () => {});
  };
  const run = () => downloadAppBundle({request, directory, update, stage: ({bytes, archivePath, mode}) => {
    assert.equal(bytes.toString(), 'tree');
    assert.equal(readFileSync(archivePath, 'utf8'), mode);
    return mode;
  }});
  await assert.rejects(run(), {code: 'HASH_MISMATCH'});
  assert.deepEqual(calls, [update.treeAsset.url, delta.url]);
  assert.deepEqual(readdirSync(directory), []);
  mode = 'missing';
  assert.equal(await run(), 'full');
  mode = 'ok';
  assert.equal(await run(), 'delta');
  update.treeAsset.sha256 = hash;
  await assert.rejects(run(), {code: 'HASH_MISMATCH'});
  assert.equal(calls.at(-1), update.treeAsset.url);
  assert.deepEqual(readdirSync(directory), []);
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
