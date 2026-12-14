export const DEFAULT_UPDATE_REPO = 'lazyq666/reroll-ai-canvas';

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const VERSION_RE = /^(\d+(?:\.\d+){1,3})(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

export function isRepoSlug(value) {
  return typeof value === 'string' && REPO_SLUG_RE.test(value.trim());
}

export function resolveUpdateRepo(env = process.env) {
  const custom = env?.REROLL_DESKTOP_UPDATE_REPO?.trim();
  return isRepoSlug(custom) ? custom : DEFAULT_UPDATE_REPO;
}

export function releasesPageUrl(repo = DEFAULT_UPDATE_REPO) {
  const slug = isRepoSlug(repo) ? repo.trim() : DEFAULT_UPDATE_REPO;
  return `https://github.com/${slug}/releases`;
}

export function isAllowedReleaseUrl(rawUrl, repo = DEFAULT_UPDATE_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  const slug = isRepoSlug(repo) ? repo.trim().toLowerCase() : DEFAULT_UPDATE_REPO.toLowerCase();
  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    if (url.hostname.toLowerCase() !== 'github.com') return false;
    const lowerPath = url.pathname.toLowerCase();
    return lowerPath === `/${slug}/releases` || lowerPath.startsWith(`/${slug}/releases/`);
  } catch {
    return false;
  }
}

export function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^desktop-/i, '').replace(/^v/i, '');
  const match = VERSION_RE.exec(cleaned);
  if (!match) return null;
  const numbers = match[1].split('.').map(part => Number.parseInt(part, 10));
  if (numbers.some(num => !Number.isSafeInteger(num) || num < 0)) return null;
  const prerelease = (match[2] || '')
    .split(/[.-]/)
    .filter(Boolean)
    .map(token => (/^\d+$/.test(token) ? [0, Number.parseInt(token, 10)] : [1, token.toLowerCase()]));
  return {
    raw: raw.trim(),
    normalized: match[2] ? `${match[1]}-${match[2]}` : match[1],
    numbers,
    prerelease,
  };
}

export function compareVersions(left, right) {
  const a = typeof left === 'object' && left?.numbers ? left : parseVersion(left);
  const b = typeof right === 'object' && right?.numbers ? right : parseVersion(right);
  if (!a || !b) return null;
  const length = Math.max(a.numbers.length, b.numbers.length);
  for (let index = 0; index < length; index++) {
    const av = a.numbers[index] ?? 0;
    const bv = b.numbers[index] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const preLength = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < preLength; index++) {
    const [aKind, aVal] = a.prerelease[index];
    const [bKind, bVal] = b.prerelease[index];
    if (aKind !== bKind) return aKind < bKind ? -1 : 1;
    if (aVal !== bVal) return aVal < bVal ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function summarizeReleaseNotes(body, maxLength = 320) {
  if (typeof body !== 'string' || !body.trim()) return '';
  const cleaned = body
    .replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .map(line => line.replace(/^#{1,6}\s+/, '').trim())
    .filter(line => line && !/^<!--.*-->$/.test(line))
    .join('\n');
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

export function selectPlatformAsset(assets, platform = process.platform, repo = DEFAULT_UPDATE_REPO) {
  if (!Array.isArray(assets)) return null;
  const valid = assets.filter(item =>
    item && typeof item.name === 'string'
    && isAllowedReleaseUrl(item.browser_download_url, repo),
  );
  const pick = predicate => valid.find(item => predicate(item.name.toLowerCase()));
  let chosen = null;
  if (platform === 'darwin') {
    chosen = pick(name => name.endsWith('.dmg'));
  } else if (platform === 'win32') {
    chosen = pick(name => name.endsWith('-setup.exe'))
      || pick(name => name.endsWith('.exe'))
      || pick(name => name.endsWith('.msi'));
  }
  if (!chosen) return null;
  return {
    name: chosen.name,
    size: Number.isFinite(chosen.size) ? chosen.size : null,
    downloadUrl: chosen.browser_download_url,
  };
}

export function initialUpdateState(currentVersion, repo = DEFAULT_UPDATE_REPO) {
  return {
    status: 'idle',
    currentVersion,
    latestVersion: null,
    tagName: null,
    releaseUrl: releasesPageUrl(repo),
    publishedAt: null,
    notes: '',
    asset: null,
    errorCode: null,
    checkedAt: null,
  };
}

export async function checkForDesktopUpdate({
  currentVersion,
  repo = DEFAULT_UPDATE_REPO,
  apiUrl = null,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const resolvedRepo = isRepoSlug(repo) ? repo.trim() : DEFAULT_UPDATE_REPO;
  const fallbackUrl = releasesPageUrl(resolvedRepo);
  const checkedAt = new Date().toISOString();
  const base = {
    currentVersion: String(currentVersion || ''),
    latestVersion: null,
    tagName: null,
    releaseUrl: fallbackUrl,
    publishedAt: null,
    notes: '',
    asset: null,
    errorCode: null,
    checkedAt,
  };

  if (typeof fetchImpl !== 'function') {
    return {...base, status: 'error', errorCode: 'NETWORK'};
  }

  const endpoint = apiUrl || `https://api.github.com/repos/${resolvedRepo}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Reroll-Desktop/${currentVersion || '0.0.0'}`,
      },
    });
  } catch (error) {
    const code = error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
    return {...base, status: 'error', errorCode: code};
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return {...base, status: 'no-release'};
  }
  if (!response.ok) {
    const errorCode = response.status === 403 || response.status === 429 ? 'RATE_LIMITED' : 'HTTP_STATUS';
    return {...base, status: 'error', errorCode};
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return {...base, status: 'error', errorCode: 'INVALID_RELEASE'};
  }

  if (!data || typeof data !== 'object' || data.draft || data.prerelease) {
    return {...base, status: 'no-release'};
  }

  const tagName = typeof data.tag_name === 'string' && data.tag_name.trim()
    ? data.tag_name.trim()
    : typeof data.name === 'string' ? data.name.trim() : '';
  const parsedLatest = parseVersion(tagName) || parseVersion(typeof data.name === 'string' ? data.name : '');
  if (!parsedLatest) {
    return {...base, status: 'error', errorCode: 'INVALID_RELEASE'};
  }

  const comparison = compareVersions(currentVersion, parsedLatest);
  if (comparison === null) {
    return {...base, status: 'error', errorCode: 'INVALID_VERSION'};
  }

  const releaseUrl = isAllowedReleaseUrl(data.html_url, resolvedRepo) ? data.html_url.trim() : fallbackUrl;
  const asset = selectPlatformAsset(data.assets, platform, resolvedRepo);

  return {
    ...base,
    status: comparison < 0 ? 'available' : 'up-to-date',
    latestVersion: parsedLatest.normalized,
    tagName: tagName || parsedLatest.normalized,
    releaseUrl,
    publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
    notes: summarizeReleaseNotes(data.body),
    asset,
  };
}
