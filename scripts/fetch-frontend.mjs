import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FRONTEND_BUNDLE_ASSET,
  FRONTEND_MANIFEST_ASSET,
  renderAdminIndexHtml,
  resolveAdminPath,
  validateAdminPath,
} from './frontend-common.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(root, 'dist');
const workDir = resolve(root, '.build/frontend-release');
const DEFAULT_REPO = 'LegspCpd/dujiao-next-edge';
const API_BASE = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const { adminPath, adminBase, staticAdminBase } = resolveAdminPath(process.argv, process.env);

class FetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
  }
}

function envFlag(name) {
  const value = process.env[name];
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function envDisabled(name) {
  const value = process.env[name];
  if (value === undefined) return false;
  return ['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
}

function isCiLike() {
  return Boolean(
    process.env.CI ||
      process.env.GITHUB_ACTIONS ||
      process.env.WORKERS_CI ||
      process.env.CF_PAGES ||
      process.env.EDGEONE ||
      process.env.EDGEONE_PAGES,
  );
}

function resolveWaitSeconds() {
  const raw = process.env.FRONTEND_WAIT_SECONDS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return isCiLike() ? 300 : 0;
}

function resolveToken() {
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'FRONTEND_RELEASE_TOKEN']) {
    const value = process.env[key];
    if (value && value.trim()) return value.trim();
  }
  return null;
}

function resolveRepo() {
  for (const key of ['FRONTEND_REPO', 'GITHUB_REPOSITORY']) {
    const value = process.env[key]?.trim();
    if (value && /^[^/\s]+\/[^/\s]+$/.test(value)) return value;
  }
  const res = spawnSync('git', ['config', '--get', 'remote.origin.url'], { cwd: root, encoding: 'utf8' });
  if (!res.error && res.status === 0) {
    const url = res.stdout.trim().replace(/\/+$/, '');
    const match = url.match(/github\.com(?::\d+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return DEFAULT_REPO;
}

function resolveCommitSha() {
  for (const key of [
    'FRONTEND_COMMIT_SHA',
    'GITHUB_SHA',
    'WORKERS_CI_COMMIT_SHA',
    'CF_PAGES_COMMIT_SHA',
    'EDGEONE_COMMIT_SHA',
    'EDGEONE_COMMIT_ID',
    'CI_COMMIT_SHA',
    'GIT_COMMIT_SHA',
    'COMMIT_SHA',
  ]) {
    const value = process.env[key]?.trim();
    if (value && /^[0-9a-f]{7,40}$/i.test(value)) return value.toLowerCase();
  }
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  if (!res.error && res.status === 0) {
    const sha = res.stdout.trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(sha)) return sha;
  }
  return null;
}

function sameCommit(a, b) {
  if (!a || !b) return false;
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
}

function describeUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function authForUrl(url, token) {
  const explicit = process.env.FRONTEND_BUNDLE_TOKEN?.trim();
  if (explicit) return explicit;
  if (!token) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'github.com' || host === 'api.github.com' || host.endsWith('.githubusercontent.com')) return token;
  } catch {
    // ignore invalid URL here; caller validates it
  }
  return null;
}

async function fetchWithTimeout(url, { token = null, headers = {}, timeoutMs = 30000 } = {}) {
  const finalHeaders = { 'User-Agent': 'dujiao-next-edge-fetch-frontend', ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  try {
    return await fetch(url, { headers: finalHeaders, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new FetchError('network', `request to ${describeUrl(url)} failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function writeResponseToFile(res, dest) {
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(dest, buf);
}

async function checkRepoAccess(repo, token) {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/repos/${repo}`, {
      token,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      timeoutMs: 10000,
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: 'auth', reason: `GitHub API returned HTTP ${res.status} for repository ${repo}` };
    }
    if (res.status === 404) {
      return { ok: false, code: 'auth', reason: `repository ${repo} not found or token has no access` };
    }
    if (!res.ok) {
      return { ok: false, code: 'http', reason: `GitHub API returned HTTP ${res.status} for repository ${repo}` };
    }
    const data = await res.json();
    return { ok: true, private: Boolean(data.private) };
  } catch (err) {
    return { ok: false, code: 'network', reason: err instanceof Error ? err.message : String(err) };
  }
}

async function getReleaseByTag(repo, tag, token) {
  const url = `${API_BASE}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetchWithTimeout(url, {
    token,
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    timeoutMs: 30000,
  });
  if (res.status === 404) return null;
  if (res.status === 401 || res.status === 403) {
    const body = await res.text().catch(() => '');
    throw new FetchError('auth', `GitHub API returned HTTP ${res.status} for release ${tag}${body ? `: ${body.slice(0, 160)}` : ''}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new FetchError('http', `GitHub API returned HTTP ${res.status} for release ${tag}${body ? `: ${body.slice(0, 160)}` : ''}`);
  }
  try {
    return await res.json();
  } catch {
    throw new FetchError('http', `GitHub API returned invalid JSON for release ${tag}`);
  }
}

async function getReleaseAssetText(release, assetName, token) {
  const asset = Array.isArray(release.assets) ? release.assets.find((item) => item && item.name === assetName) : null;
  if (!asset) return null;
  const url = asset.url || asset.browser_download_url;
  if (!url) return null;
  const res = await fetchWithTimeout(url, { token, headers: { Accept: 'application/octet-stream' }, timeoutMs: 30000 });
  if (res.status === 404) return null;
  if (res.status === 401 || res.status === 403) {
    throw new FetchError('auth', `GitHub returned HTTP ${res.status} downloading ${assetName}`);
  }
  if (!res.ok) throw new FetchError('http', `GitHub returned HTTP ${res.status} downloading ${assetName}`);
  return await res.text();
}

async function downloadReleaseAsset(release, assetName, token, dest) {
  const asset = Array.isArray(release.assets) ? release.assets.find((item) => item && item.name === assetName) : null;
  if (!asset) return false;
  const url = asset.url || asset.browser_download_url;
  if (!url) return false;
  const res = await fetchWithTimeout(url, { token, headers: { Accept: 'application/octet-stream' }, timeoutMs: 120000 });
  if (res.status === 404) return false;
  if (res.status === 401 || res.status === 403) {
    throw new FetchError('auth', `GitHub returned HTTP ${res.status} downloading ${assetName}`);
  }
  if (!res.ok) throw new FetchError('http', `GitHub returned HTTP ${res.status} downloading ${assetName}`);
  await writeResponseToFile(res, dest);
  return true;
}

async function resolveFullSha(repo, sha, token) {
  if (!sha || sha.length >= 40) return sha;
  try {
    const res = await fetchWithTimeout(`${API_BASE}/repos/${repo}/commits/${encodeURIComponent(sha)}`, {
      token,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      timeoutMs: 15000,
    });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data.sha === 'string' && /^[0-9a-f]{40}$/i.test(data.sha)) return data.sha.toLowerCase();
    }
  } catch {
    // fall back to the short SHA
  }
  return sha;
}

function buildTagCandidates(sha) {
  const explicit = process.env.FRONTEND_RELEASE_TAG?.trim();
  if (explicit) return [explicit];
  if (sha) {
    const tags = [`frontend-${sha}`];
    if (sha.length < 40) tags.push(`frontend-${sha.slice(0, 12)}`);
    tags.push('frontend-latest');
    return [...new Set(tags)];
  }
  return ['frontend-latest'];
}

async function tryDownloadTag({ repo, tag, token, sha, archivePath }) {
  if (token) {
    const release = await getReleaseByTag(repo, tag, token);
    if (!release) return { ok: false, code: 'not_found', reason: `release ${tag} not found` };
    if (tag === 'frontend-latest' && sha) {
      const manifestText = await getReleaseAssetText(release, FRONTEND_MANIFEST_ASSET, token);
      if (!manifestText) return { ok: false, code: 'stale', reason: `release ${tag} has no ${FRONTEND_MANIFEST_ASSET}` };
      let manifest;
      try {
        manifest = JSON.parse(manifestText);
      } catch {
        return { ok: false, code: 'stale', reason: `release ${tag} has an invalid manifest` };
      }
      if (!sameCommit(manifest.commit, sha)) {
        return {
          ok: false,
          code: 'stale',
          reason: `release ${tag} is for commit ${manifest.commit || 'unknown'}, expected ${sha}`,
        };
      }
    }
    const ok = await downloadReleaseAsset(release, FRONTEND_BUNDLE_ASSET, token, archivePath);
    if (!ok) return { ok: false, code: 'not_found', reason: `asset ${FRONTEND_BUNDLE_ASSET} not found in release ${tag}` };
    return { ok: true, tag };
  }

  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
  if (tag === 'frontend-latest' && sha) {
    const manifestRes = await fetchWithTimeout(`${base}/${FRONTEND_MANIFEST_ASSET}`, { timeoutMs: 30000 });
    if (manifestRes.status === 404) {
      return { ok: false, code: 'stale', reason: `release ${tag} has no ${FRONTEND_MANIFEST_ASSET}` };
    }
    if (manifestRes.status === 401 || manifestRes.status === 403) {
      return { ok: false, code: 'auth', reason: `GitHub returned HTTP ${manifestRes.status} for ${tag}` };
    }
    if (!manifestRes.ok) {
      return { ok: false, code: 'http', reason: `GitHub returned HTTP ${manifestRes.status} for ${tag}` };
    }
    let manifest;
    try {
      manifest = await manifestRes.json();
    } catch {
      return { ok: false, code: 'stale', reason: `release ${tag} has an invalid manifest` };
    }
    if (!sameCommit(manifest.commit, sha)) {
      return {
        ok: false,
        code: 'stale',
        reason: `release ${tag} is for commit ${manifest.commit || 'unknown'}, expected ${sha}`,
      };
    }
  }
  const res = await fetchWithTimeout(`${base}/${FRONTEND_BUNDLE_ASSET}`, { timeoutMs: 120000 });
  if (res.status === 404) {
    return {
      ok: false,
      code: 'not_found',
      reason: `release asset ${tag}/${FRONTEND_BUNDLE_ASSET} not found (private repositories require GITHUB_TOKEN/GH_TOKEN/FRONTEND_RELEASE_TOKEN or FRONTEND_BUNDLE_URL)`,
    };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, code: 'auth', reason: `GitHub returned HTTP ${res.status} downloading ${tag}` };
  }
  if (!res.ok) return { ok: false, code: 'http', reason: `GitHub returned HTTP ${res.status} downloading ${tag}` };
  await writeResponseToFile(res, archivePath);
  return { ok: true, tag };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function downloadPrebuilt({ repo, token, sha, waitSeconds, archivePath }) {
  const bundleUrl = process.env.FRONTEND_BUNDLE_URL?.trim();
  if (bundleUrl) {
    let parsed;
    try {
      parsed = new URL(bundleUrl);
    } catch {
      throw new FetchError('config', `invalid FRONTEND_BUNDLE_URL: ${bundleUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new FetchError('config', 'FRONTEND_BUNDLE_URL must be an http(s) URL');
    }
    const res = await fetchWithTimeout(bundleUrl, { token: authForUrl(bundleUrl, token), timeoutMs: 120000 });
    if (!res.ok) {
      const code = res.status === 401 || res.status === 403 ? 'auth' : 'http';
      throw new FetchError(code, `FRONTEND_BUNDLE_URL returned HTTP ${res.status}`);
    }
    await writeResponseToFile(res, archivePath);
    return { ok: true, tag: 'FRONTEND_BUNDLE_URL' };
  }

  const tags = buildTagCandidates(sha);
  let canWait = waitSeconds > 0;
  if (canWait) {
    const access = await checkRepoAccess(repo, token);
    if (!access.ok) {
      if (access.code === 'auth' || access.code === 'http') {
        return { ok: false, code: access.code, reason: access.reason };
      }
      canWait = false;
      console.warn(`[fetch-frontend] could not verify repository access (${access.reason}); skipping wait`);
    } else if (!token && access.private) {
      canWait = false;
      console.warn(`[fetch-frontend] no GitHub token and ${repo} is private; skipping wait for release ${tags[0]}`);
    }
  }

  const deadline = Date.now() + waitSeconds * 1000;
  let last = null;
  let lastLog = 0;
  if (canWait) console.log(`[fetch-frontend] waiting up to ${waitSeconds}s for release ${tags[0]} in ${repo}...`);

  while (true) {
    for (const tag of tags) {
      try {
        const result = await tryDownloadTag({ repo, tag, token, sha, archivePath });
        if (result.ok) return result;
        last = result;
        if (result.code === 'auth' || result.code === 'http') break;
      } catch (err) {
        if (err instanceof FetchError) {
          last = { ok: false, code: err.code, reason: err.message };
          if (err.code === 'auth' || err.code === 'http') break;
        } else {
          last = { ok: false, code: 'error', reason: err instanceof Error ? err.message : String(err) };
        }
      }
    }
    if (!canWait || Date.now() >= deadline) break;
    if (last && (last.code === 'auth' || last.code === 'http')) break;
    const now = Date.now();
    if (now - lastLog >= 30000) {
      const remaining = Math.max(0, Math.ceil((deadline - now) / 1000));
      console.log(`[fetch-frontend] release not ready yet (${last?.reason || 'not found'}); retrying in 10s (${remaining}s left)...`);
      lastLog = now;
    }
    await sleep(Math.min(10000, Math.max(0, deadline - Date.now())));
  }
  return last || { ok: false, code: 'not_found', reason: 'no release candidate found' };
}

function extractAndInstall(archivePath) {
  const stagingDir = join(workDir, 'extract');
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  const archiveRel = relative(root, archivePath).split(sep).join('/');
  const stagingRel = relative(root, stagingDir).split(sep).join('/');
  const res = spawnSync('tar', ['-xzf', archiveRel, '-C', stagingRel], {
    cwd: root,
    stdio: 'inherit',
  });
  if (res.error) throw new Error(`failed to run tar: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`tar exited with code ${res.status}`);

  const indexFile = join(stagingDir, 'index.html');
  const adminIndexFile = join(stagingDir, 'admin', 'index.html');
  if (!existsSync(indexFile) || !existsSync(adminIndexFile)) {
    throw new Error('release bundle is missing index.html or admin/index.html');
  }
  const html = readFileSync(adminIndexFile, 'utf8');
  const rendered = renderAdminIndexHtml(html, { adminBase, staticAdminBase });
  writeFileSync(adminIndexFile, rendered);

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  cpSync(stagingDir, distDir, { recursive: true });
}

function runLocalBuild() {
  const args = [resolve(root, 'scripts/build-frontend.mjs'), `--admin-path=${adminPath}`];
  if (staticAdminBase) args.push('--static-admin-base');
  const res = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: process.env });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}

function printHelp() {
  console.log(`Usage: node scripts/fetch-frontend.mjs [--static-admin-base] [--admin-path=/admin]

Downloads the prebuilt frontend bundle (${FRONTEND_BUNDLE_ASSET}) from a GitHub Release
and extracts it into dist/. Falls back to scripts/build-frontend.mjs when unavailable.

Environment:
  FRONTEND_RELEASE_TAG         Explicit release tag (default: frontend-<commit-sha>, or frontend-latest)
  FRONTEND_REPO                GitHub repo owner/name (default: GITHUB_REPOSITORY or git remote)
  GITHUB_TOKEN / GH_TOKEN      Token for private repository release downloads
  FRONTEND_RELEASE_TOKEN       Alternative token variable
  FRONTEND_BUNDLE_URL          Direct bundle URL (overrides GitHub Release lookup)
  FRONTEND_BUNDLE_TOKEN        Optional bearer token for FRONTEND_BUNDLE_URL
  FRONTEND_WAIT_SECONDS        Max seconds to wait for the release (default: 300 in CI, 0 locally)
  FRONTEND_PREBUILT=0          Skip download and build frontend locally
  FRONTEND_REQUIRE_PREBUILT=1  Fail instead of falling back to a local build
  FRONTEND_COMMIT_SHA          Override commit SHA used to locate frontend-<sha>`);
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const adminPathError = validateAdminPath(adminPath);
  if (adminPathError) {
    console.error(`[fetch-frontend] invalid ADMIN_PATH: ${adminPathError}`);
    process.exit(1);
  }

  if (envDisabled('FRONTEND_PREBUILT')) {
    console.log('[fetch-frontend] FRONTEND_PREBUILT is disabled; building frontend locally');
    runLocalBuild();
    return;
  }

  const requirePrebuilt = envFlag('FRONTEND_REQUIRE_PREBUILT');
  const bundleUrl = process.env.FRONTEND_BUNDLE_URL?.trim();
  const token = resolveToken();
  const repo = bundleUrl ? null : resolveRepo();
  const rawSha = bundleUrl ? null : resolveCommitSha();
  const sha = rawSha ? await resolveFullSha(repo, rawSha, token) : null;
  const waitSeconds = bundleUrl ? 0 : resolveWaitSeconds();
  const archivePath = join(workDir, FRONTEND_BUNDLE_ASSET);

  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  try {
    if (bundleUrl) {
      console.log('[fetch-frontend] downloading prebuilt frontend from FRONTEND_BUNDLE_URL');
    } else {
      console.log(
        `[fetch-frontend] looking for prebuilt frontend in ${repo}${sha ? ` @ ${sha}` : ''}${token ? ' (authenticated)' : ''}`,
      );
    }
    const result = await downloadPrebuilt({ repo, token, sha, waitSeconds, archivePath });
    if (!result.ok) throw new FetchError(result.code || 'not_found', result.reason || 'prebuilt frontend not found');
    extractAndInstall(archivePath);
    console.log(
      `[fetch-frontend] installed prebuilt frontend from ${result.tag} into dist/ (${
        staticAdminBase ? `static admin base ${adminBase}` : 'runtime admin base placeholder'
      })`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (requirePrebuilt) {
      console.error(`[fetch-frontend] failed to install prebuilt frontend: ${message}`);
      console.error('[fetch-frontend] FRONTEND_REQUIRE_PREBUILT is enabled; refusing to build locally');
      process.exit(1);
    }
    console.warn(`[fetch-frontend] prebuilt frontend unavailable (${message}); falling back to local frontend build`);
    rmSync(workDir, { recursive: true, force: true });
    runLocalBuild();
    return;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[fetch-frontend] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
