import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {releaseSequence} from '../electron/config.mjs';
import * as overlay from '../electron/app-overlay.mjs';

test('tree digest matches Python key order, Unicode escapes and code point sorting without a trailing LF', () => {
  // Generated with Python hashlib.sha256(json.dumps(sorted(files, key=lambda f: f["path"]),
  // sort_keys=True, separators=(",", ":")).encode()).hexdigest()
  const files = ['😀.txt', '中.json', '\ue000', 'é'].map((name, size) => ({
    sha256: 'a'.repeat(64), size, path: 'static/' + name, mode: '0644',
  }));
  assert.equal(overlay.computeTreeSha256(files), '870cbd65819983ba56920848796e5b7e3e39bb68a86d3c300d17d25604e704a1');
  assert.equal(files[0].path, 'static/😀.txt');
});

const versionOf = n => '2026.12.15.' + n;
const digest = data => createHash('sha256').update(data).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');
const codedError = error => typeof error.code === 'string' && !!error.code;
const entry = (path, data = 'body', mode = '0644') => ({path, data, mode});
const sample = n => [entry('VERSION', versionOf(n) + '\n'), entry('backend/main.py', 'print(1)', '0755')];

function treeFor(n, entries = sample(n)) {
  const files = entries.map(({path, data, mode}) => ({path, size: Buffer.byteLength(data), sha256: digest(data), mode}));
  return {
    schema_version: 1, product: 'reroll-desktop', version: versionOf(n), release_sequence: releaseSequence(versionOf(n)),
    tree_sha256: overlay.computeTreeSha256(files), files, file_count: files.length,
    unpacked_bytes: files.reduce((total, file) => total + file.size, 0),
  };
}

test('the signed metadata binds every tree field and only strict UTF-8 is allowed', () => {
  assert.equal(overlay.MAX_APP_TREE_BYTES, 2 * 1024 ** 2);
  assert.equal(overlay.MAX_APP_BUNDLE_BYTES, 64 * 1024 ** 2);
  assert.equal(overlay.MAX_UNPACKED_APP_BYTES, 128 * 1024 ** 2);
  const tree = treeFor(2);
  const {files, schema_version, product, ...meta} = tree;
  const parse = (data, expected = meta) => overlay.parseAndVerifyAppTree(data, expected);
  assert.deepEqual(parse(bytes(tree)), tree);
  for (const field of Object.keys(meta)) {
    for (const value of [null, undefined, 'wrong', 0]) {
      assert.throws(() => parse(bytes(tree), {...meta, [field]: value}), codedError, field);
    }
  }
  for (const patch of [{schema_version: 2}, {product: 'other'}, {version: '2026.12.15.01'},
    {version: '2026.12.15'}, {version: '2026.02.29.1', release_sequence: 2026022901},
    {release_sequence: 2026121503}, {file_count: 3}, {unpacked_bytes: 2}, {tree_sha256: 'c'.repeat(64)},
    {files: null}, {files: [...files].reverse()}, {extra: true}]) {
    const bad = {...tree, ...patch};
    assert.throws(() => parse(bytes(bad), bad), codedError);
  }
  for (const data of [null, bytes([]), bytes(null), Buffer.from('{'), Buffer.concat([Buffer.from('\ufeff'), bytes(tree)]),
    Buffer.concat([bytes(tree), Buffer.alloc(overlay.MAX_APP_TREE_BYTES, 32)])]) {
    assert.throws(() => parse(data), codedError);
  }
  const other = treeFor(2, [...sample(2), entry('static/\ufffd')]);
  const invalidUtf8 = Buffer.from(bytes(other).toString().replace('\ufffd', '\xff'), 'latin1');
  assert.throws(() => parse(invalidUtf8, other), codedError);
  const mislabeled = treeFor(2, sample(1));
  assert.throws(() => parse(bytes(mislabeled), mislabeled), codedError);
});

test('even a self-consistent tree cannot contain unsafe, duplicate, excluded or colliding paths', () => {
  for (const paths of [['/static/a'], ['C:/static/a'], ['static/C:bad'], ['static/../z'], ['static/./z'],
    ['static/'], ['static//a'], ['static\\a'], ['static/x\u0000'], ['static/x\n'], ['static/\ud800'],
    ['static/NUL.txt'], ['static/a.'], ['python/a'], ['app-tree.json'], ['.reroll-desktop-compat.json'],
    ['backend/.reroll-desktop-compat.json'], ['static/é', 'static/e\u0301'],
    ['tools/reroll-mcp/tests/a'], ['backend/__pycache__/a'], ['backend/.env.test'], ['static/a', 'static/a'],
    ['static/A', 'static/a'], ['static/A/x', 'static/a/y'], ['static/A', 'static/a/y'], ['static/a', 'static/a/b']]) {
    const tree = treeFor(2, paths.map(p => entry(p)));
    assert.throws(() => overlay.parseAndVerifyAppTree(bytes(tree), tree), codedError, paths.join(', '));
  }
});

test('invalid permissions, digests, per-file and aggregate sizes are rejected before extraction', () => {
  const tree = treeFor(2);
  for (const patch of [{size: -1}, {size: 1.5}, {size: '3'}, {size: 64 * 1024 ** 2 + 1}, {mode: '0777'},
    {mode: 0o644}, {sha256: 'z'.repeat(64)}, {sha256: 'a'.repeat(63)}, {extra: null}]) {
    const files = [{...tree.files[1], ...patch}];
    const bad = {...tree, files, file_count: 1, unpacked_bytes: files[0].size, tree_sha256: overlay.computeTreeSha256(files)};
    assert.throws(() => overlay.parseAndVerifyAppTree(bytes(bad), bad), codedError);
  }
  const files = Array.from({length: 9}, (_, i) => ({...tree.files[0], path: 'static/' + i, size: 16 * 1024 ** 2}));
  const big = {...tree, files, file_count: 9, unpacked_bytes: files[0].size * 9, tree_sha256: overlay.computeTreeSha256(files)};
  assert.throws(() => overlay.parseAndVerifyAppTree(bytes(big), big), codedError);
});

function scratch(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'reroll-overlay-'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  return root;
}

function writeFiles(root, entries) {
  for (const {path: name, data, mode} of entries) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, data);
    fs.chmodSync(file, Number.parseInt(mode, 8));
  }
}

test('business scan follows copy_project and ignores the embedded runtime and excluded inputs', t => {
  const dir = scratch(t);
  const entries = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'VERSION', 'backend/main.py', 'requirements.lock.txt',
    'resources/file', 'static/images/test/movie', 'tools/reroll-mcp/src/a'].map(name => entry(name));
  const excluded = ['python/bin/python', 'licenses/info', '.reroll-backend-runtime.json', '.reroll-desktop-compat.json',
    'README.md', 'backend/.ENV.test', 'static/.DS_Store', 'backend/.cache/a', 'static/._a', 'backend/secret.pem',
    'backend/x.sqlite-wal', 'static/assets/x', 'backend/x.pyc', 'backend/__pycache__/a', 'tests/x', 'tools/other',
    'tools/reroll-mcp/tests/a', 'tools/reroll-mcp/build/a', 'tools/reroll-mcp/dist/a'];
  writeFiles(dir, [...entries, ...excluded.map(name => entry(name))]);
  const result = overlay.scanDirectoryTree(dir);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.tree_sha256, treeFor(1, entries).tree_sha256);
});

test('strict scan rejects missing, modified, extra and linked files and executable mode changes', t => {
  const dir = scratch(t);
  const tree = treeFor(1);
  const scan = () => overlay.scanDirectoryTree(dir, tree);
  writeFiles(dir, sample(1));
  assert.equal(scan().ok, true);
  for (const extra of ['static/extra', 'extra.txt', 'backend/extra.pyc']) {
    writeFiles(dir, [entry(extra)]);
    assert.equal(scan().ok, false, extra);
    fs.rmSync(path.join(dir, extra));
  }
  const main = path.join(dir, 'backend/main.py');
  if (process.platform !== 'win32') {
    fs.chmodSync(main, 0o644);
    assert.equal(scan().ok, false);
  }
  writeFiles(dir, [entry('backend/main.py', 'print(2)', '0755')]);
  assert.equal(scan().ok, false);
  fs.unlinkSync(main);
  assert.equal(scan().ok, false);
  writeFiles(dir, sample(1));
  const other = path.join(scratch(t), 'other');
  fs.linkSync(main, other);
  assert.equal(scan().ok, false);
  fs.unlinkSync(main);
  if (process.platform !== 'win32') {
    fs.symlinkSync(other, main);
    assert.equal(scan().ok, false);
    assert.equal(overlay.scanDirectoryTree(dir).ok, false);
  }
});

function tarMember({path: name, data, mode, type = '0', prefix = '', link = '', size = Buffer.byteLength(data)}) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(mode.padStart(7, '0'), 100);
  header.write('0000000\0'.repeat(2), 108);
  header.write(size.toString(8).padStart(11, '0'), 124);
  header.write('00000000000\0        ', 136);
  header.write(type, 156);
  header.write(link, 157, 100);
  header.write('ustar\0' + '00', 257);
  header.write(prefix, 345, 155);
  header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, Buffer.from(data), Buffer.alloc((512 - Buffer.byteLength(data) % 512) % 512)]);
}

const tar = entries => Buffer.concat([...entries.map(tarMember), Buffer.alloc(1024)]);
const folder = name => ({...entry(name + '/', '', '0755'), type: '5'});

function pax(name, key = 'path') {
  const field = ' ' + key + '=' + name + '\n';
  let length = 0;
  while (length !== Buffer.byteLength(length + field)) length = Buffer.byteLength(length + field);
  return {...entry('././@PaxHeader', length + field, '0000'), type: 'x'};
}

function fixture(t, entries = sample(1)) {
  const root = scratch(t);
  const bundledDir = path.join(root, 'backend-runtime');
  const dataDir = path.join(root, 'data');
  const storage = path.join(dataDir, 'updates/overlays');
  const versions = path.join(storage, 'versions');
  const staging = path.join(storage, 'staging');
  const archivePath = path.join(root, 'app.tar.gz');
  writeFiles(bundledDir, entries);
  const compat = {
    version: versionOf(1), release_sequence: 2026121501, shell_hash: '7'.repeat(64),
    runtime_compat_hash: '8'.repeat(64), protocol_version: 1,
    app_tree_sha256: overlay.scanDirectoryTree(bundledDir).tree_sha256,
  };
  const boot = (patch = {}) => new overlay.AppOverlayStore({dataDir, bundledDir, bundledCompat: {...compat, ...patch}});
  const store = boot();
  function stage(n, files = sample(n), packed = files, options = {}) {
    const tree = treeFor(n, files);
    fs.writeFileSync(archivePath, Buffer.isBuffer(packed) ? packed : gzipSync(tar(packed)));
    return store.stageOverlay({
      version: tree.version, release_sequence: tree.release_sequence, tree, archivePath, mode: 'full', ...options,
    });
  }
  return {root, boot, store, stage, dataDir, bundledDir, compat, storage, versions, staging, archivePath};
}

test('a full ustar + PAX package publishes a verified tree, including long and empty files', async t => {
  const {stage, versions, staging} = fixture(t);
  const prefix = 'static/' + 'x'.repeat(96);
  const long = 'static/中文/' + 'n'.repeat(140);
  const files = [...sample(2), entry(prefix + '/empty', ''), entry(long, '业务内容')];
  const packed = [folder('backend'), ...sample(2), folder('static'), {...entry('empty', ''), prefix, type: '\0'},
    pax(long), entry('static/??/truncated', '业务内容')];
  const result = await stage(2, files, packed);
  const expected = treeFor(2, files);
  const projectDir = path.join(versions, versionOf(2));
  assert.deepEqual(result, {projectDir, version: versionOf(2), release_sequence: 2026121502, tree_sha256: expected.tree_sha256});
  assert.equal(fs.readFileSync(path.join(projectDir, long), 'utf8'), '业务内容');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(projectDir, 'app-tree.json'))), expected);
  assert.equal(overlay.scanDirectoryTree(projectDir, expected).ok, true);
  assert.deepEqual(fs.readdirSync(staging), []);
});

test('delta copies unchanged bytes without links, applies new content and permissions, and omits deleted files', async t => {
  const base = [...sample(1), entry('static/a'), entry('static/gone'), entry('static/run')];
  const {stage, bundledDir} = fixture(t, base);
  const files = [...sample(2), entry('static/a'), entry('static/new', 'new'), entry('static/run', 'body', '0755')];
  const packed = [files[0], files[3], files[4]];
  const {projectDir} = await stage(2, files, packed, {mode: 'delta', baseProjectDir: bundledDir});
  assert.equal(overlay.scanDirectoryTree(projectDir, treeFor(2, files)).ok, true);
  assert.equal(fs.existsSync(path.join(projectDir, 'static/gone')), false);
  const copied = path.join(projectDir, 'static/a');
  assert.equal(fs.statSync(copied).nlink, 1);
  fs.writeFileSync(copied, 'tampered');
  assert.equal(fs.readFileSync(path.join(bundledDir, 'static/a'), 'utf8'), 'body');
});

test('tar rejects links, devices, FIFO, traversal, collisions, duplicate headers and extra files', async t => {
  const {stage, versions, staging} = fixture(t);
  const files = sample(2);
  const [first, second] = files;
  const invalid = [
    ...['1', '2', '3', '4', '6', '7', 'L', 'K', 'g'].map(type => [{...first, type}, second]),
    [{...first, link: 'outside'}, second], [first, {...second, mode: '4755'}],
    [first, {...second, mode: '0644'}], [first, {...second, data: 'print(2)'}], [first], [first, first, second],
    [first, second, entry('static/extra')], [first, second, entry('Backend/main.py')],
    [folder('backend'), folder('backend'), ...files], [folder('backend'), folder('Backend'), ...files],
    [folder('../escape'), ...files], [folder('/absolute'), ...files], [folder('backend/\u0001'), ...files],
    [folder('static/extra'), ...files],
    [first, {...second, prefix: '..'}], [first, {...second, path: 'backend/../backend/main.py'}],
    [first, {...second, path: 'backend\\main.py'}], [first, {...second, path: 'C:/backend/main.py'}],
  ];
  for (const packed of invalid) {
    await assert.rejects(stage(2, files, packed), codedError, JSON.stringify(packed));
    assert.deepEqual(fs.readdirSync(staging), []);
  }
  assert.deepEqual(fs.readdirSync(versions), []);
});

test('PAX can only name the next safe member and cannot override type, links, size or a dangerous raw path', async t => {
  const {stage} = fixture(t);
  const [a, b] = sample(2);
  const ok = pax(b.path);
  for (const packed of [
    [a, pax('../outside'), b], [a, pax('/absolute'), b], [a, pax('backend/main.py\n'), b],
    [a, ok, {...b, path: '../outside'}], [a, ok, {...b, type: '2'}], [a, ok, {...b, type: '1'}],
    [a, ok, {...b, prefix: '/absolute'}], [a, {...ok, path: '../outside'}, b],
    [a, pax('elsewhere', 'linkpath'), b], [a, pax(String(b.data.length), 'size'), b],
    [a, {...ok, data: '4 path=backend/main.py\n'}, b], [a, ok, ok, b],
    [a, {...ok, data: ok.data + ok.data}, b], [a, b, ok], [a, b, ok, entry('placeholder', b.data, b.mode)],
  ]) {
    await assert.rejects(stage(2, [a, b], packed), codedError, JSON.stringify(packed));
  }
});

test('rejects invalid checksums, truncated archives, hidden trailing payload and gzip bombs', async t => {
  const {stage, staging, archivePath, store} = fixture(t);
  const files = sample(2);
  const raw = tar(files);
  const bad = Buffer.from(raw);
  bad[120] ^= 1;
  const archive = gzipSync(raw);
  // Concatenated gzip members expand beyond 128 MiB, while the actual test fixture stays small.
  const bomb = Buffer.concat([archive, ...Array(2050).fill(gzipSync(Buffer.alloc(65536)))]);
  for (const data of [Buffer.from('bad'), gzipSync(bad), gzipSync(raw.subarray(0, -512)), archive.subarray(0, -4),
    gzipSync(Buffer.concat([raw, raw])), gzipSync(tar([{...files[0], size: 128 * 1024 ** 2 + 1}])),
    gzipSync(tar([{...pax('foo'), size: 2 * 1024 ** 2 + 1}])), bomb]) {
    await assert.rejects(stage(2, files, data), codedError);
    assert.deepEqual(fs.readdirSync(staging), []);
  }
  fs.truncateSync(archivePath, overlay.MAX_APP_BUNDLE_BYTES + 1);
  const tree = treeFor(2);
  await assert.rejects(store.stageOverlay({version: tree.version, release_sequence: tree.release_sequence, tree,
    archivePath, mode: 'full'}), codedError);
});

test('delta rejects a modified source, hard links, symlinks and symlinked baseline directories', async t => {
  const {stage, bundledDir, staging, root} = fixture(t);
  const fail = () => assert.rejects(stage(2, sample(2), [sample(2)[0]], {mode: 'delta', baseProjectDir: bundledDir}), codedError);
  const file = path.join(bundledDir, 'backend/main.py');
  fs.writeFileSync(file, 'print(2)');
  await fail();
  fs.writeFileSync(file, 'print(1)');
  const other = path.join(root, 'other');
  fs.linkSync(file, other);
  await fail();
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(other, file);
    await fail();
    fs.unlinkSync(file);
  }
  fs.renameSync(other, file);
  const backend = path.dirname(file);
  const outside = path.join(root, 'outside');
  fs.renameSync(backend, outside);
  fs.symlinkSync(outside, backend, 'junction');
  await fail();
  assert.equal(fs.readFileSync(path.join(outside, 'main.py'), 'utf8'), 'print(1)');
  assert.deepEqual(fs.readdirSync(staging), []);
});

const begin = (store, n) => store.beginTrial(versionOf(n), releaseSequence(versionOf(n)));
const saved = f => JSON.parse(fs.readFileSync(path.join(f.storage, 'active.json')));
const installed = f => fs.readdirSync(f.versions).sort();

async function activate(f, n) {
  const {projectDir} = await f.stage(n);
  assert.equal(begin(f.store, n), projectDir);
  f.store.commitTrial(versionOf(n));
  return projectDir;
}

test('boot returns the complete bundled state and scans historical baselines without a fingerprint', t => {
  const f = fixture(t);
  const store = f.boot({app_tree_sha256: undefined});
  const runtime = {mode: 'bundled', version: versionOf(1), release_sequence: 2026121501,
    projectDir: f.bundledDir, tree_sha256: f.compat.app_tree_sha256};
  assert.deepEqual(store.reconcileOnBoot(), {...runtime, activeVersion: null, previousVersion: null,
    failedVersions: [], recoveredFromCrash: false, failedVersion: null});
  assert.deepEqual(store.getActiveRuntime(), runtime);
});

test('delta selection needs an exact live version, sequence and local tree, otherwise falls back to full', async t => {
  const f = fixture(t);
  const {store, compat} = f;
  const hash = compat.app_tree_sha256;
  const delta = {base_version: versionOf(1), base_release_sequence: 2026121501, base_tree_sha256: hash};
  const full = {name: 'full'};
  const tree = {name: 'tree'};
  const select = (candidate, digest = hash) => store.selectBundlePlan({delta: candidate, full, tree}, digest);
  assert.deepEqual(select(delta), {kind: 'delta', asset: delta, treeAsset: tree});
  for (const candidate of [null, undefined, {...delta, base_version: versionOf(2)},
    {...delta, base_release_sequence: 2026121502}, {...delta, base_tree_sha256: '0'.repeat(64)}]) {
    assert.deepEqual(select(candidate), {kind: 'full', asset: full, treeAsset: tree});
  }
  assert.equal(select(delta, '0'.repeat(64)).kind, 'full');
  await activate(f, 2);
  assert.equal(select(delta).kind, 'full');
  const current = store.getActiveRuntime();
  const next = {base_version: current.version, base_release_sequence: current.release_sequence,
    base_tree_sha256: current.tree_sha256};
  assert.equal(select(next, current.tree_sha256).kind, 'delta');
  fs.writeFileSync(path.join(current.projectDir, 'backend/main.py'), 'changed');
  assert.equal(select(next, current.tree_sha256).kind, 'full');
  assert.equal(select(next, overlay.scanDirectoryTree(current.projectDir).tree_sha256).kind, 'full');
});

test('a staged or pending trial never changes active until the right commit, and cleanup retains one rollback', async t => {
  const f = fixture(t);
  const {store} = f;
  const initial = store.getActiveRuntime();
  const v2 = await f.stage(2);
  assert.deepEqual(store.getActiveRuntime(), initial);
  assert.throws(() => store.commitTrial(versionOf(2)), codedError);
  assert.throws(() => store.beginTrial(versionOf(2), 2), codedError);
  assert.equal(begin(store, 2), v2.projectDir);
  assert.throws(() => begin(store, 2), codedError);
  assert.throws(() => store.commitTrial(versionOf(3)), codedError);
  assert.throws(() => store.abortTrial(versionOf(3), 'wrong'), codedError);
  assert.equal(saved(f).active_version, null);
  assert.equal(saved(f).pending.version, v2.version);
  assert.equal(saved(f).pending.release_sequence, v2.release_sequence);
  assert.ok(saved(f).pending.started_at);
  assert.deepEqual(store.getActiveRuntime(), initial);
  store.commitTrial(v2.version);
  assert.deepEqual(store.getActiveRuntime(), {mode: 'overlay', ...v2});
  assert.equal(saved(f).pending, null);
  await activate(f, 3);
  const staged = await f.stage(4);
  begin(store, 4);
  assert.equal(saved(f).active_version, versionOf(3));
  assert.equal(saved(f).previous_version, versionOf(2));
  assert.equal(store.getActiveRuntime().version, versionOf(3));
  store.commitTrial(staged.version);
  assert.deepEqual(installed(f), [versionOf(3), versionOf(4)]);
  assert.deepEqual(f.boot().reconcileOnBoot(), {mode: 'overlay', ...staged, activeVersion: versionOf(4),
    previousVersion: versionOf(3), failedVersions: [], recoveredFromCrash: false, failedVersion: null});
});

test('safe replacement only affects uncommitted candidates and cannot touch the running tree', async t => {
  const f = fixture(t);
  const {projectDir} = await f.stage(2);
  const invalid = [sample(2)[0]];
  await assert.rejects(f.stage(2, sample(2), invalid), codedError);
  assert.equal(overlay.scanDirectoryTree(projectDir, treeFor(2)).ok, true);
  const changed = [...sample(2), entry('static/new')];
  await f.stage(2, changed);
  assert.equal(overlay.scanDirectoryTree(projectDir, treeFor(2, changed)).ok, true);
  begin(f.store, 2);
  await assert.rejects(f.stage(2), codedError);
  f.store.commitTrial(versionOf(2));
  await assert.rejects(f.stage(2), codedError);
  await assert.rejects(f.stage(1), codedError);
  for (const patch of [{version: '../outside'}, {release_sequence: -1}, {mode: 'unknown'},
    {mode: 'delta'}, {tree: treeFor(2)}]) {
    await assert.rejects(f.stage(3, sample(3), sample(3), patch), codedError);
  }
  assert.equal(overlay.scanDirectoryTree(projectDir, treeFor(2, changed)).ok, true);
  assert.deepEqual(installed(f), [versionOf(2)]);
  assert.deepEqual(fs.readdirSync(f.staging), []);
});

test('failed trials are quarantined across restarts and an explicit successful retry clears quarantine', async t => {
  const f = fixture(t);
  const {store} = f;
  const projectDir = await activate(f, 2);
  await f.stage(3);
  begin(store, 3);
  const fallback = store.abortTrial(versionOf(3), 'timeout');
  assert.deepEqual(fallback, {mode: 'overlay', projectDir, version: versionOf(2), release_sequence: 2026121502});
  assert.equal(store.isFailedVersion(versionOf(3)), true);
  assert.deepEqual(installed(f), [versionOf(2)]);
  assert.deepEqual(f.boot().reconcileOnBoot().failedVersions, [versionOf(3)]);
  await activate(f, 3);
  assert.equal(store.isFailedVersion(versionOf(3)), false);
  assert.deepEqual(saved(f).failed_versions, []);
});

test('a crash during a trial recovers the last confirmed overlay or bundle exactly once', async t => {
  for (const prior of [1, 2]) {
    const f = fixture(t);
    if (prior === 2) await activate(f, 2);
    await f.stage(3);
    begin(f.store, 3);
    const result = f.boot().reconcileOnBoot();
    assert.equal(result.version, versionOf(prior));
    assert.equal(result.recoveredFromCrash, true);
    assert.equal(result.failedVersion, versionOf(3));
    assert.deepEqual(result.failedVersions, [versionOf(3)]);
    assert.deepEqual(installed(f), prior === 2 ? [versionOf(2)] : []);
    assert.equal(saved(f).pending, null);
    assert.equal(f.boot().reconcileOnBoot().recoveredFromCrash, false);
  }
});

test('boot checks every active file and persisted metadata against the pinned tree before selecting previous', async t => {
  for (const damage of [
    dir => fs.writeFileSync(path.join(dir, 'backend/main.py'), 'print(0)'),
    dir => fs.writeFileSync(path.join(dir, 'unauthorized.py'), 'extra'),
    dir => fs.unlinkSync(path.join(dir, 'VERSION')),
    dir => fs.writeFileSync(path.join(dir, 'app-tree.json'), '{}'),
    dir => {
      const altered = [...sample(3), entry('static/untrusted')];
      writeFiles(dir, altered);
      fs.writeFileSync(path.join(dir, 'app-tree.json'), bytes(treeFor(3, altered)));
    },
  ]) {
    const f = fixture(t);
    const prior = await activate(f, 2);
    damage(await activate(f, 3));
    const result = f.boot().reconcileOnBoot();
    assert.equal(result.mode, 'overlay');
    assert.equal(result.projectDir, prior);
    assert.equal(result.version, versionOf(2));
    assert.equal(result.previousVersion, null);
    assert.deepEqual(result.failedVersions, [versionOf(3)]);
    assert.equal(result.failedVersion, versionOf(3));
    assert.deepEqual(installed(f), [versionOf(2)]);
  }
});

test('rollback quarantines a failed active, verifies the previous tree, then falls back to the bundle', async t => {
  const f = fixture(t);
  const prior = await activate(f, 2);
  await activate(f, 3);
  const rolled = f.store.rollbackActive('startup failure');
  assert.equal(rolled.ok, true);
  assert.equal(rolled.repairRequired, false);
  assert.equal(rolled.fallback.projectDir, prior);
  assert.deepEqual(rolled.fallback, f.store.getActiveRuntime());
  await activate(f, 4);
  fs.writeFileSync(path.join(prior, 'VERSION'), 'tampered');
  const bundled = f.store.rollbackActive('startup failure');
  assert.equal(bundled.ok, true);
  assert.equal(bundled.fallback.mode, 'bundled');
  assert.equal(bundled.fallback.projectDir, f.bundledDir);
  for (const n of [2, 3, 4]) assert.equal(f.store.isFailedVersion(versionOf(n)), true);
  assert.deepEqual(installed(f), []);
});

test('repair is required when neither a verified previous nor an intact bundle can be used', async t => {
  const f = fixture(t);
  const prior = await activate(f, 2);
  await activate(f, 3);
  fs.writeFileSync(path.join(prior, 'app-tree.json'), '{}');
  fs.writeFileSync(path.join(f.bundledDir, 'VERSION'), 'corrupted');
  assert.deepEqual(f.store.rollbackActive('startup failure'), {ok: false, fallback: null, repairRequired: true});
  assert.deepEqual(f.boot().reconcileOnBoot(), {ok: false, repairRequired: true});
  assert.throws(() => f.store.getActiveRuntime(), {code: 'REPAIR_REQUIRED'});
  assert.deepEqual(installed(f), []);
});

test('newer, equal, or incompatible shell installations retire old pointers and files', async t => {
  for (const patch of [{revision: 3}, {revision: 4}, {shell_hash: '0'.repeat(64)},
    {runtime_compat_hash: '1'.repeat(64)}, {protocol_version: 2}]) {
    const f = fixture(t);
    await activate(f, 2);
    await activate(f, 3);
    const {revision = 1, ...compat} = patch;
    writeFiles(f.bundledDir, sample(revision));
    const version = versionOf(revision);
    const store = f.boot({...compat, version, release_sequence: releaseSequence(version),
      app_tree_sha256: overlay.scanDirectoryTree(f.bundledDir).tree_sha256});
    const result = store.reconcileOnBoot();
    assert.equal(result.mode, 'bundled');
    assert.equal(result.activeVersion, null);
    assert.equal(result.previousVersion, null);
    assert.deepEqual(result.failedVersions, []);
    assert.deepEqual(installed(f), []);
  }
});

test('boot does not retain a previous version older than a newly installed compatible shell', async t => {
  const f = fixture(t);
  await activate(f, 2);
  await activate(f, 4);
  writeFiles(f.bundledDir, sample(3));
  const store = f.boot({version: versionOf(3), release_sequence: 2026121503,
    app_tree_sha256: overlay.scanDirectoryTree(f.bundledDir).tree_sha256});
  const result = store.reconcileOnBoot();
  assert.equal(result.activeVersion, versionOf(4));
  assert.equal(result.previousVersion, null);
  assert.deepEqual(installed(f), [versionOf(4)]);
});

test('failed pre-launch or pre-commit verification preserves the confirmed tree', async t => {
  const f = fixture(t);
  const good = await activate(f, 2);
  for (const duringTrial of [false, true]) {
    const {projectDir, version} = await f.stage(3);
    if (duringTrial) begin(f.store, 3);
    fs.writeFileSync(path.join(projectDir, 'backend/main.py'), 'print(2)');
    assert.throws(() => duringTrial ? f.store.commitTrial(version) : begin(f.store, 3), codedError);
    assert.equal(f.store.getActiveRuntime().projectDir, good);
    assert.equal(f.store.abortTrial(version, 'corruption').projectDir, good);
    assert.deepEqual(installed(f), [versionOf(2)]);
  }
});

test('a linked ancestor cannot redirect a delta source or writable overlay location', async t => {
  const f = fixture(t);
  const alias = path.join(scratch(t), 'linked');
  fs.symlinkSync(f.root, alias, 'junction');
  const indirect = path.join(alias, 'backend-runtime');
  assert.equal(overlay.scanDirectoryTree(indirect).ok, false);
  await assert.rejects(f.stage(2, sample(2), [sample(2)[0]], {mode: 'delta', baseProjectDir: indirect}), codedError);
  fs.writeFileSync(f.archivePath, gzipSync(tar(sample(2))));
  const tree = treeFor(2);
  await assert.rejects(f.store.stageOverlay({tree, version: tree.version, release_sequence: tree.release_sequence,
    mode: 'full', archivePath: path.join(alias, 'app.tar.gz')}), codedError);
  assert.throws(() => new overlay.AppOverlayStore({dataDir: path.join(alias, 'redirected'),
    bundledDir: f.bundledDir, bundledCompat: f.compat}), codedError);
  assert.equal(fs.existsSync(path.join(f.root, 'redirected')), false);
});

test('boot removes abandoned staging entries, ignores invalid state paths and never follows a version symlink', async t => {
  const f = fixture(t);
  const versionDir = await activate(f, 2);
  const sentinel = path.join(f.root, 'protected');
  fs.renameSync(versionDir, sentinel);
  fs.symlinkSync(sentinel, versionDir, 'junction');
  fs.symlinkSync(sentinel, path.join(f.staging, 'leftover'), 'junction');
  const state = {...saved(f), previous_version: '../../../protected', pending: {version: '../protected'}};
  fs.writeFileSync(path.join(f.storage, 'active.json'), bytes(state));
  const result = f.boot().reconcileOnBoot();
  assert.equal(result.mode, 'bundled');
  assert.deepEqual(result.failedVersions, [versionOf(2)]);
  assert.deepEqual(fs.readdirSync(f.staging), []);
  assert.deepEqual(installed(f), []);
  assert.equal(overlay.scanDirectoryTree(sentinel, treeFor(2)).ok, true);
});

test('a historical bundle without an embedded fingerprint is still rechecked after a trial fails', async t => {
  const f = fixture(t);
  const store = f.boot({app_tree_sha256: undefined});
  assert.equal(store.reconcileOnBoot().mode, 'bundled');
  const tree = treeFor(2);
  fs.writeFileSync(f.archivePath, gzipSync(tar(sample(2))));
  await store.stageOverlay({version: tree.version, release_sequence: tree.release_sequence, tree,
    archivePath: f.archivePath, mode: 'full'});
  begin(store, 2);
  fs.writeFileSync(path.join(f.bundledDir, 'backend/main.py'), 'print(0)');
  assert.throws(() => store.abortTrial(versionOf(2), 'offline'), {code: 'REPAIR_REQUIRED'});
});

test('a PAX fallback truncated exactly at a path separator still yields the full validated path', async t => {
  const f = fixture(t);
  const name = 'static/' + 'a'.repeat(92) + '/file';
  const files = [...sample(2), entry(name)];
  const {projectDir} = await f.stage(2, files, [...sample(2), pax(name), entry(name.slice(0, 100))]);
  assert.equal(fs.readFileSync(path.join(projectDir, name), 'utf8'), 'body');
});

test('a damaged delta leaves the live overlay intact and a retry can copy from that same overlay', async t => {
  const f = fixture(t);
  const old = [...sample(2), entry('resources/deleted')];
  const {projectDir: baseProjectDir} = await f.stage(2, old);
  begin(f.store, 2);
  f.store.commitTrial(versionOf(2));
  const before = saved(f);
  const options = {mode: 'delta', baseProjectDir};
  const next = [...sample(3), entry('static/new', 'good')];
  await assert.rejects(f.stage(3, next, [next[0], entry('static/new', 'evil')], options), codedError);
  assert.deepEqual(saved(f), before);
  assert.deepEqual(installed(f), [versionOf(2)]);
  const {projectDir} = await f.stage(3, next, [next[0], next[2]], options);
  assert.equal(fs.existsSync(path.join(projectDir, 'resources/deleted')), false);
  assert.equal(fs.statSync(path.join(projectDir, 'backend/main.py')).nlink, 1);
  begin(f.store, 3);
  f.store.commitTrial(versionOf(3));
  assert.deepEqual(installed(f), [versionOf(2), versionOf(3)]);
  assert.equal(overlay.scanDirectoryTree(baseProjectDir, treeFor(2, old)).ok, true);
});
