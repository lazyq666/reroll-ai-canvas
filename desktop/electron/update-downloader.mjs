import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readFile, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {MAX_APP_BUNDLE_BYTES, MAX_APP_TREE_BYTES} from './app-overlay.mjs';
import {writeAtomic} from './config.mjs';

const CDN_HOSTS = new Set([
  'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
]);
export const MAX_INSTALLER_BYTES = 2 * 1024 ** 3;
export const updateError = code => Object.assign(new Error(code), {code});

export function allowedUpdateUrl(value, repo) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
    if (CDN_HOSTS.has(url.hostname)) return true;
    if (url.hostname === 'api.github.com') return url.pathname === `/repos/${repo}/releases/latest`;
    const prefix = `/${repo}/releases/download/`;
    return url.hostname === 'github.com' && url.pathname.startsWith(prefix)
      && /^desktop-v[\d.]+\/[A-Za-z0-9_.-]+$/.test(url.pathname.slice(prefix.length));
  } catch {
    return false;
  }
}

// Keep the request and its abort listener alive through the last byte of the body.
// Electron requires a synchronous decision on *each* manual redirect.
export function updateTransport(net, session, repo) {
  return (url, {headers, signal, timeoutMs = 15000, idleMs = 30000}, consume) => new Promise((resolve, reject) => {
    if (!allowedUpdateUrl(url, repo)) throw updateError('UNTRUSTED_URL');
    if (signal?.aborted) throw updateError('CANCELLED');
    const request = net.request({
      url, method: 'GET', session, credentials: 'omit', useSessionCookies: false, cache: 'no-store',
      redirect: 'manual', headers: {'User-Agent': 'Reroll-Desktop', 'Accept-Encoding': 'identity', ...headers},
    });
    let redirects = 0;
    let response;
    let failure;
    let closed = false;
    const abort = () => fail('CANCELLED');
    const timeout = () => fail('TIMEOUT');
    const deadline = setTimeout(timeout, timeoutMs);
    const idle = setTimeout(timeout, idleMs);
    function close() {
      closed = true;
      clearTimeout(deadline);
      clearTimeout(idle);
      signal?.removeEventListener('abort', abort);
      if (!response?.readableEnded) request.abort();
    }
    function fail(code) {
      if (closed || failure) return;
      failure = updateError(code);
      if (response) {
        // Wait for the consumer to finish closing its file handle before allowing a retry.
        response.destroy(failure);
        request.abort();
      } else {
        close();
        reject(failure);
      }
    }
    signal?.addEventListener('abort', abort, {once: true});
    request.on('redirect', (status, method, next) => {
      if (closed || failure) return;
      if (++redirects > 5 || method !== 'GET' || ![301, 302, 303, 307, 308].includes(status)
          || !allowedUpdateUrl(next, repo)) return fail('UNTRUSTED_URL');
      request.followRedirect();
    });
    // Electron 45 can close the writable side immediately after finish, before
    // the response arrives. Only abort, error, or a deadline end the read early.
    request.on('error', () => fail('NETWORK'));
    request.once('abort', () => fail('NETWORK'));
    request.once('response', async body => {
      if (closed) return;
      response = body;
      body.on('error', () => fail('NETWORK'));
      body.once('aborted', () => fail('NETWORK'));
      try {
        const result = await consume(body, () => idle.refresh());
        if (failure) throw failure;
        resolve(result);
      } catch (error) {
        reject(failure || error);
      } finally {
        close();
      }
    });
    try { request.end(); } catch { fail('NETWORK'); }
  });
}

function header(body, name) {
  const value = body.headers[name];
  if (Array.isArray(value)) {
    if (value.length !== 1) throw updateError('INVALID_RESPONSE');
    return value[0];
  }
  return value;
}

function checkStatus(body) {
  const code = body.statusCode;
  if (code === 403 || code === 429) {
    const retry = header(body, 'retry-after');
    const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    const reset = Number(header(body, 'x-ratelimit-reset')) * 1000;
    const error = updateError('RATE_LIMITED');
    error.retryAt = Math.max(retryAt || 0, reset || 0);
    throw error;
  }
  if (code !== 200 && code !== 206) throw updateError('HTTP_STATUS');
}

function checkLength(body, max, exact = false) {
  const encoding = header(body, 'content-encoding');
  const length = header(body, 'content-length');
  if (encoding != null && encoding.toLowerCase() !== 'identity') throw updateError('INVALID_ENCODING');
  if (length != null && (!/^(0|[1-9]\d*)$/.test(length) || Number(length) > max
      || (exact && Number(length) !== max))) throw updateError('INVALID_SIZE');
  return length == null ? null : Number(length);
}

export function readUpdateBytes(request, url, limit, {api = false, signal} = {}) {
  const headers = {Accept: api ? 'application/vnd.github+json' : 'application/octet-stream'};
  return request(url, {headers, signal}, async (body, touch) => {
    if (api && body.statusCode === 404) return null;
    checkStatus(body);
    if (body.statusCode !== 200 || header(body, 'content-range') != null) throw updateError('INVALID_RESPONSE');
    const expected = checkLength(body, limit);
    const chunks = [];
    let length = 0;
    for await (const chunk of body.iterator({destroyOnReturn: false})) {
      touch();
      length += chunk.length;
      if (length > (expected ?? limit)) throw updateError('INVALID_SIZE');
      chunks.push(chunk);
    }
    if (expected != null && length !== expected) throw updateError('INVALID_SIZE');
    return Buffer.concat(chunks);
  });
}

const strongTag = value => typeof value === 'string' && /^"[\x21\x23-\x7e]{1,512}"$/.test(value);
const httpDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toUTCString() === value;

function validator(body) {
  const etag = header(body, 'etag');
  if (etag != null) return strongTag(etag) ? etag : null;
  const modified = header(body, 'last-modified');
  const date = header(body, 'date');
  // An HTTP-date is strong enough for If-Range only with the origin's clock evidence.
  return httpDate(modified) && httpDate(date) && Date.parse(date) - Date.parse(modified) >= 60000 ? modified : null;
}

async function fileInfo(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw updateError('INVALID_FILE');
  return info;
}

async function partial(part, metadata, asset) {
  try {
    const {size} = await fileInfo(part);
    if (!size || size >= asset.size || (await fileInfo(metadata)).size > 4096) return null;
    const saved = JSON.parse(await readFile(metadata, 'utf8'));
    if (saved.url !== asset.url || saved.size !== asset.size || saved.sha256 !== asset.sha256
        || !(strongTag(saved.validator) || httpDate(saved.validator))) return null;
    return {size, validator: saved.validator};
  } catch {
    return null;
  }
}

export async function verifyInstaller(file, asset, signal) {
  if ((await fileInfo(file)).size !== asset.size) throw updateError('INVALID_SIZE');
  const hash = createHash('sha256');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== asset.size) throw updateError('INVALID_FILE');
    let total = 0;
    for await (const chunk of handle.createReadStream({autoClose: false, signal})) {
      total += chunk.length;
      if (total > asset.size) throw updateError('INVALID_SIZE');
      hash.update(chunk);
    }
    const current = await fileInfo(file);
    if (current.dev !== info.dev || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs
        || total !== asset.size || hash.digest('hex') !== asset.sha256) throw updateError('HASH_MISMATCH');
  } finally {
    await handle.close();
  }
}

async function writeBody(body, touch, part, metadata, asset, offset, onProgress, signal) {
  const flags = offset ? constants.O_WRONLY | constants.O_APPEND : constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
  const handle = await open(part, flags | (constants.O_NOFOLLOW || 0), 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== offset) throw updateError('INVALID_FILE');
    const token = metadata && validator(body);
    if (!offset && token) {
      writeAtomic(metadata, JSON.stringify({url: asset.url, sha256: asset.sha256, size: asset.size, validator: token}));
    }
    let received = offset;
    onProgress(received, asset.size);
    for await (const chunk of body.iterator({destroyOnReturn: false})) {
      touch();
      signal?.throwIfAborted();
      if (received + chunk.length > asset.size) throw updateError('INVALID_SIZE');
      await handle.writeFile(chunk);
      received += chunk.length;
      onProgress(received, asset.size);
    }
    if (received !== asset.size) throw updateError('INCOMPLETE');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Business archives are small, single-response assets. A missing delta may be
// replaced by the signed full bundle. A malformed or corrupt response must fail.
export async function downloadAppBundle({request, directory, update, stage, signal,
  onProgress = () => {}, onVerify = () => {}}) {
  const {treeAsset, fullAsset} = update;
  const valid = (asset, limit) => Number.isSafeInteger(asset?.size) && asset.size > 0 && asset.size <= limit;
  if (!valid(treeAsset, MAX_APP_TREE_BYTES) || !valid(fullAsset, MAX_APP_BUNDLE_BYTES)
      || !valid(update.asset, MAX_APP_BUNDLE_BYTES)) throw updateError('INVALID_ASSET');
  const bytes = await readUpdateBytes(request, treeAsset.url, treeAsset.size, {signal});
  if (bytes.length !== treeAsset.size || createHash('sha256').update(bytes).digest('hex') !== treeAsset.sha256) {
    throw updateError('HASH_MISMATCH');
  }
  signal?.throwIfAborted();
  await mkdir(directory, {recursive: true, mode: 0o700});
  if (!(await lstat(directory)).isDirectory()) throw updateError('INVALID_FILE');
  const archivePath = path.join(directory, randomUUID() + '.tar.gz');
  const download = (asset, delta) => request(asset.url, {
    headers: {Accept: 'application/octet-stream'}, signal, timeoutMs: 10 * 60 * 1000,
  }, async (body, touch) => {
    if (delta && [404, 410].includes(body.statusCode)) return false;
    checkStatus(body);
    if (body.statusCode !== 200 || header(body, 'content-range') != null) throw updateError('INVALID_RESPONSE');
    checkLength(body, asset.size, true);
    await writeBody(body, touch, archivePath, null, asset, 0,
      received => onProgress(treeAsset.size + received, treeAsset.size + asset.size), signal);
    return true;
  });
  try {
    let {asset} = update;
    let delta = update.kind === 'hot-delta';
    if (!await download(asset, delta)) {
      asset = fullAsset;
      delta = false;
      await download(asset, false);
    }
    signal?.throwIfAborted();
    onVerify();
    await verifyInstaller(archivePath, asset, signal);
    signal?.throwIfAborted();
    return await stage({bytes, archivePath, mode: delta ? 'delta' : 'full'});
  } finally {
    await rm(archivePath, {force: true});
  }
}

export async function downloadInstaller({request, directory, asset, signal, onProgress = () => {}, onVerify = () => {}}) {
  if (!/^Reroll_[\d.]+_(?:aarch64\.dmg|x64(?:-setup\.exe|\.msi))$/.test(asset.name)
      || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_INSTALLER_BYTES
      || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw updateError('INVALID_ASSET');
  await mkdir(directory, {recursive: true, mode: 0o700});
  if (!(await lstat(directory)).isDirectory()) throw updateError('INVALID_FILE');
  const final = path.join(directory, asset.name);
  const part = final + '.part';
  const metadata = part + '.json';
  const clear = () => Promise.all([rm(part, {force: true}), rm(metadata, {force: true})]);
  let resume = await partial(part, metadata, asset);
  if (!resume) await clear();
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = resume ? {Range: `bytes=${resume.size}-`, 'If-Range': resume.validator} : {};
    const complete = await request(asset.url, {headers, signal, timeoutMs: 2 * 60 * 60 * 1000}, async (body, touch) => {
      if (body.statusCode === 416) return false;
      checkStatus(body);
      if (body.statusCode === 206) {
        if (!resume) return false;
        try {
          const range = `bytes ${resume.size}-${asset.size - 1}/${asset.size}`;
          if (header(body, 'content-range') !== range || validator(body) !== resume.validator) return false;
          checkLength(body, asset.size - resume.size, true);
        } catch {
          return false;
        }
      } else {
        // A 200 in response to If-Range is a new complete representation.
        if (header(body, 'content-range') != null) return false;
        checkLength(body, asset.size, true);
        if (resume) await clear();
        resume = null;
      }
      try {
        await writeBody(body, touch, part, metadata, asset, resume?.size ?? 0, onProgress, signal);
      } catch (error) {
        if (resume && ['INVALID_SIZE', 'INCOMPLETE'].includes(error.code)) return false;
        throw error;
      }
      return true;
    });
    if (complete) break;
    await clear();
    resume = null;
    if (attempt) throw updateError('INVALID_RANGE');
  }
  signal?.throwIfAborted();
  onVerify();
  try {
    await verifyInstaller(part, asset, signal);
  } catch (error) {
    await clear();
    throw error;
  }
  signal?.throwIfAborted();
  await rm(metadata, {force: true});
  await rename(part, final);
  return final;
}
