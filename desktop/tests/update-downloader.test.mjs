import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough, Readable} from 'node:stream';
import test from 'node:test';
import {
  allowedUpdateUrl, downloadInstaller, readUpdateBytes, updateTransport, verifyInstaller,
} from '../electron/update-downloader.mjs';

const repo = 'owner/project';
const name = 'Reroll_2026.12.14.2_aarch64.dmg';
const url = `https://github.com/${repo}/releases/download/desktop-v2026.12.14.2/${name}`;
const api = `https://api.github.com/repos/${repo}/releases/latest`;
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123?token=123';
const contents = Buffer.from('abcdefghij');
const asset = {name, url, size: contents.length, sha256: createHash('sha256').update(contents).digest('hex')};
const range = {'content-range': 'bytes 4-9/10', 'content-length': '6', etag: '"stable"'};

function response(statusCode, data, headers = {}) {
  return Object.assign(data instanceof Readable ? data : Readable.from([Buffer.from(data)]), {statusCode, headers});
}

function transport(...steps) {
  const calls = [];
  const session = {partition: 'test'};
  const request = updateTransport({
    request(options) {
      const next = steps.shift();
      assert.ok(next, 'unexpected request');
      const call = {options, followed: 0, aborted: false};
      calls.push(call);
      const req = new EventEmitter();
      req.abort = () => { call.aborted = true; };
      req.followRedirect = () => { call.followed++; };
      req.end = () => queueMicrotask(() => {
        req.emit('finish');
        req.emit('close'); // Electron closes its writable stream before reading the response.
        if (typeof next === 'function') next(req, call);
        else req.emit('response', next);
      });
      return req;
    },
  }, session, repo);
  return {request, calls, session};
}

function fixture(t, ...steps) {
  const directory = mkdtempSync(path.join(tmpdir(), 'reroll-download-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const {request, calls} = transport(...steps);
  const file = path.join(directory, name);
  const part = file + '.part';
  function partial(overrides = {}) {
    writeFileSync(part, 'abcd');
    writeFileSync(part + '.json', JSON.stringify({...asset, validator: '"stable"', ...overrides}));
  }
  return {calls, file, part, partial, download: options => downloadInstaller({directory, asset, request, ...options})};
}

test('omits cookies, uses a dedicated session and approves only exact HTTPS domains on every redirect', async () => {
  const unsafe = [
    url.replace('https:', 'http:'), url.replace('github.com', 'user:secret@github.com'),
    url.replace('github.com', 'github.com:444'), url.replace('/owner/', '/wrong/'), api + '/anything',
    cdn.replace('release-assets.', 'x.'), cdn.replace('.com/', '.com.evil.org/'), 'https://github.com/evil',
    'https://github.com.evil.org/', 'file:///tmp/file', 'https://127.0.0.1/', 'data:text/plain,malicious', 'invalid',
  ];
  for (const entry of unsafe) {
    assert.equal(allowedUpdateUrl(entry, repo), false);
    const {request, calls} = transport(req => {
      req.emit('redirect', 302, 'GET', cdn);
      req.emit('redirect', 307, 'GET', entry);
    });
    await assert.rejects(readUpdateBytes(request, url, 100), {code: 'UNTRUSTED_URL'});
    assert.equal(calls[0].followed, 1);
    assert.ok(calls[0].aborted);
    await assert.rejects(readUpdateBytes(request, entry, 100), {code: 'UNTRUSTED_URL'});
    assert.equal(calls.length, 1);
  }
  const {request, calls, session} = transport(req => {
    req.emit('redirect', 302, 'GET', cdn);
    req.emit('response', response(200, 'ok'));
  });
  assert.equal((await readUpdateBytes(request, url, 2)).toString(), 'ok');
  const {options, followed} = calls[0];
  assert.equal(followed, 1);
  assert.equal(options.session, session);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.useSessionCookies, false);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.headers['Accept-Encoding'], 'identity');
  assert.equal(options.headers.Cookie, undefined);
  const loop = transport(req => { for (let i = 0; i < 6; i++) req.emit('redirect', 302, 'GET', cdn); });
  await assert.rejects(readUpdateBytes(loop.request, url, 5), {code: 'UNTRUSTED_URL'});
  assert.equal(loop.calls[0].followed, 5);
});

test('deadlines cover connection, stalled bodies and slow streams, without reading past metadata limits', async () => {
  for (const stage of ['connect', 'body', 'slow']) {
    const {request, calls} = transport(req => {
      if (stage === 'connect') return;
      const body = new PassThrough();
      req.emit('response', response(200, body));
      body.write('a');
      if (stage === 'slow') {
        const id = setInterval(() => body.write('b'), 4);
        body.once('close', () => clearInterval(id));
      }
    });
    const short = (url, options, consume) => request(url, {...options, timeoutMs: 50, idleMs: stage === 'body' ? 10 : 100}, consume);
    await assert.rejects(readUpdateBytes(short, api, 4096, {api: true}), {code: 'TIMEOUT'});
    assert.equal(calls[0].aborted, true);
  }
  for (const body of [response(200, 'abc'), response(200, '', {'content-length': ['5000']}),
    response(200, 'aa', {'content-length': ['2', '2']}), response(200, 'a', {'content-length': '2'}),
    response(200, 'a', {'content-encoding': 'gzip'}), response(206, 'a')]) {
    await assert.rejects(readUpdateBytes(transport(body).request, url, 2));
  }
  const rate = transport(response(429, '', {'retry-after': ['3600']}));
  const before = Date.now();
  await assert.rejects(readUpdateBytes(rate.request, url, 2), error =>
    error.code === 'RATE_LIMITED' && error.retryAt >= before + 3600000);
});

test('cancels a stalled download, then verifies the entire resumed file and detects changes before opening', async t => {
  const stream = new PassThrough();
  stream.write('abcd');
  const {file, part, calls, download} = fixture(t,
    response(200, stream, {etag: ['"stable"']}), response(206, 'efghij', range));
  const controller = new AbortController();
  await assert.rejects(download({signal: controller.signal, onProgress: n => { if (n === 4) controller.abort(); }}),
    {code: 'CANCELLED'});
  assert.ok(calls[0].aborted);
  assert.equal(readFileSync(part, 'utf8'), 'abcd');
  assert.equal(existsSync(file), false);
  const progress = [];
  assert.equal(await download({onProgress: (n, total) => progress.push([n, total])}), file);
  assert.equal(calls[1].options.headers.Range, 'bytes=4-');
  assert.equal(calls[1].options.headers['If-Range'], '"stable"');
  assert.deepEqual(progress, [[4, 10], [10, 10]]);
  assert.deepEqual(readFileSync(file), contents);
  assert.equal(existsSync(part + '.json'), false);
  writeFileSync(file, 'abcdefghix');
  await assert.rejects(verifyInstaller(file, asset), {code: 'HASH_MISMATCH'});
});

test('an ignored Range (200) always starts from byte zero', async t => {
  const {partial, download, calls} = fixture(t, response(200, contents, {'content-length': '10', etag: '"changed"'}));
  partial();
  assert.deepEqual(readFileSync(await download()), contents);
  assert.equal(calls[0].options.headers.Range, 'bytes=4-');
  assert.equal(calls.length, 1);
});

test('416 or an invalid 206 discards the old fragment and retries once without a range', async t => {
  for (const first of [response(416, ''), response(206, 'efghijx', range), response(206, 'ef', range), ...[
    {'content-range': 'bytes 3-9/10'}, {'content-range': 'bytes 4-8/10'}, {'content-range': 'bytes 4-9/11'},
    {'content-length': '5'}, {'content-encoding': 'gzip'}, {etag: null}, {etag: '"other"'}, {etag: 'W/"stable"'},
    {'content-range': ['bytes 4-9/10', 'bytes 4-9/10']},
  ].map(patch => response(206, 'efghij', {...range, ...patch}))]) {
    const {partial, download, calls} = fixture(t, first, response(200, contents));
    partial();
    assert.deepEqual(readFileSync(await download()), contents);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].options.headers.Range, 'bytes=4-');
    assert.equal(calls[1].options.headers.Range, undefined);
    assert.equal(calls[1].options.headers['If-Range'], undefined);
  }
  const {partial, download, calls, part} = fixture(t, response(416, ''), response(416, ''));
  partial();
  await assert.rejects(download(), {code: 'INVALID_RANGE'});
  assert.equal(calls.length, 2);
  assert.equal(existsSync(part), false);
});

test('resume needs identical signed asset metadata and a strong validator', async t => {
  for (const patch of [{size: 9}, {url: url + '?old'}, {sha256: 'a'.repeat(64)}, {validator: 'W/"stable"'},
    {validator: null}, {validator: 'malformed'}, {validator: '"a"\r\nCookie: secret'}]) {
    const {partial, download, calls} = fixture(t, response(200, contents));
    partial(patch);
    await download();
    assert.equal(calls[0].options.headers.Range, undefined);
  }
  const modified = 'Mon, 14 Dec 2026 09:00:00 GMT';
  const date = 'Mon, 14 Dec 2026 09:02:00 GMT';
  const {download, calls} = fixture(t, response(200, 'abcd', {'last-modified': modified, date}),
    response(206, 'efghij', {...range, etag: undefined, 'last-modified': modified, date}));
  await assert.rejects(download(), {code: 'INCOMPLETE'});
  assert.deepEqual(readFileSync(await download()), contents);
  assert.equal(calls[1].options.headers['If-Range'], modified);
});

test('oversize, truncated, compressed and corrupt data cannot become an installer', async t => {
  for (const [body, code] of [
    [response(200, 'abcdefghijk'), 'INVALID_SIZE'], [response(200, 'abcd'), 'INCOMPLETE'],
    [response(200, contents, {'content-encoding': 'br'}), 'INVALID_ENCODING'],
    [response(200, '0123456789'), 'HASH_MISMATCH'], [response(200, contents, {'content-length': '1000'}), 'INVALID_SIZE'],
  ]) {
    const {file, download} = fixture(t, body);
    await assert.rejects(download(), {code});
    assert.equal(existsSync(file), false);
  }
  const resume = fixture(t, response(206, 'efghij', range));
  resume.partial();
  writeFileSync(resume.part, 'xxxx');
  await assert.rejects(resume.download(), {code: 'HASH_MISMATCH'});
  assert.equal(existsSync(resume.part), false);
});
