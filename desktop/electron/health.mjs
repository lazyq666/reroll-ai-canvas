import http from 'node:http';
import https from 'node:https';
import {isLabel, isPort, isTeamId, releaseSequence} from './config.mjs';
import {isLanIpv4} from './network.mjs';

const runtimePath = '/api/runtime/status';
const stages = new Set(['starting', 'setup_required', 'ready', 'recovery_required']);
export function isAppVersion(value) {
  if (typeof value !== 'string' || value.length > 80) return false;
  const match = /^(\d{4})\.(\d{2})\.(\d{2})\.[1-9]\d*$/.exec(value);
  if (!match || match[1] === '0000') return false;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date);
}
export const canOpenCanvas = status => status && ['setup_required', 'ready', 'recovery_required'].includes(status.stage);

class HostError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function hostOrigin(baseUrl, {loopback = true} = {}) {
  const invalid = () => new HostError('INVALID_URL', 'Enter an HTTP or HTTPS server origin');
  if (typeof baseUrl !== 'string' || baseUrl.length > 256) throw invalid();
  let url;
  try { url = new URL(baseUrl.trim()); } catch { throw invalid(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash || url.port === '0'
      || !(isLanIpv4(url.hostname) || (loopback && url.hostname === '127.0.0.1'))) {
    throw invalid();
  }
  return url;
}

function requestLocal(url, {method = 'GET', body, timeout = 1500, maxBytes = 16 * 1024, signal} = {}, resource = false) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = {Accept: resource ? '*/*' : 'application/json'};
    if (encoded) Object.assign(headers, {'Content-Type': 'application/json', 'Content-Length': encoded.length});
    // Explicit agents have no proxyEnv. Chromium and the OS proxy are outside this request path.
    const client = url.protocol === 'https:' ? https : http;
    const agent = new client.Agent({keepAlive: false});
    const unreachable = () => new HostError('UNREACHABLE', 'Could not reach the Reroll host');
    const request = client.request(url, {method, agent, headers, signal}, response => {
      if (resource ? response.statusCode !== 200 : response.statusCode < 200 || response.statusCode >= 300) {
        reject(new HostError('HTTP_STATUS', `The host returned HTTP ${response.statusCode}`));
        response.destroy();
        return;
      }
      let length = 0;
      const chunks = [];
      response.on('error', () => reject(unreachable()));
      response.on('data', chunk => {
        length += chunk.length;
        if (length <= maxBytes) {
          if (!resource) chunks.push(chunk);
        } else {
          reject(new HostError('INVALID_STATUS', 'The host returned an invalid Reroll runtime status'));
          response.destroy();
        }
      });
      response.on('end', () => {
        if (resource) return length ? resolve() : reject(unreachable());
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new HostError('INVALID_STATUS', 'The host returned an invalid Reroll runtime status'));
        }
      });
    });
    // A deadline also covers DNS, TLS and slow responses that keep the socket active.
    const timer = setTimeout(() => request.destroy(unreachable()), timeout);
    timer.unref();
    request.on('error', () => reject(unreachable()));
    request.once('close', () => { clearTimeout(timer); agent.destroy(); });
    request.end(encoded);
  });
}

export function requestJson(url, options) {
  return requestLocal(url, options);
}

export async function verifyTrialHost({port, team_id, installation_id, version, requireReady = true}, signal) {
  if (!isPort(port) || !isTeamId(team_id) || !releaseSequence(version)) throw new HostError('INVALID_STATUS', 'Invalid trial');
  const origin = `http://127.0.0.1:${port}/`;
  const status = await verifyHost(origin, team_id, {signal});
  if (status.installation_id !== installation_id || status.app_version !== version) {
    throw new HostError('TRIAL_MISMATCH', 'The host identity or version changed');
  }
  if (status.stage === 'starting') return null;
  if (status.stage !== 'ready' && (requireReady || status.stage !== 'setup_required')) {
    throw new HostError('TRIAL_NOT_READY', 'The workspace is unavailable');
  }
  // The workbench HTML redirects anonymous requests to login. Probe the
  // public shell script and design tokens without borrowing a canvas cookie.
  await Promise.all(['/static/css/design-tokens.css', '/static/js/studio-shell.js'].map(file =>
    requestLocal(new URL(file, origin), {signal, maxBytes: 4 * 1024 ** 2}, true)));
  return status;
}

export async function verifyHost(baseUrl, expectedTeamId, options = {}) {
  const base = hostOrigin(baseUrl, options);
  if (expectedTeamId != null && !isTeamId(expectedTeamId)) {
    throw new HostError('INVALID_TEAM', 'The expected team ID is invalid');
  }
  const status = await requestJson(new URL(runtimePath, base), options);
  const port = Number(base.port || (base.protocol === 'https:' ? 443 : 80));
  if (!status || !stages.has(status.stage) || !isTeamId(status.team_id) || !isLabel(status.team_name)
      || !isAppVersion(status.app_version) || !isPort(status.lan_port) || status.lan_port !== port
      || typeof status.installation_id !== 'string' || !/^[0-9a-f]{24}$/.test(status.installation_id)) {
    throw new HostError('INVALID_STATUS', 'The host returned an invalid Reroll runtime status');
  }
  if (expectedTeamId != null && status.team_id.toLowerCase() !== expectedTeamId.toLowerCase()) {
    throw new HostError('TEAM_MISMATCH', 'The host belongs to a different team');
  }
  return {
    ...status,
    team_id: status.team_id.toLowerCase(),
    baseUrl: base.href,
  };
}
