'use strict';
/*
 * updater.js — miniMall Studio learns about its own updates from a one-app store feed.
 * Ported from minimaCore Desktop's main/updater.js (same rules; Electron's app/shell swapped for Node + the OS).
 *
 * The feed is a single manifest-only JSON (the PandaApps convention: metadata in the feed, binaries on
 * GitHub Releases, sha256 per file), written by build/publish-feed.sh:
 *   https://eurobuddha.com/pandaapps/minimall-studio.json
 *   { "app": "miniMall Studio", "version": "0.1.4", "date": "…", "notes": "…",
 *     "platforms": { "mac-arm64": { "file": "https://github.com/eurobuddha/minimall-core/releases/download/v0.1.4/miniMall-Studio-0.1.4-mac.dmg", "sha256": "…", "size": 123 },
 *                    "win-x64": {…Setup.exe…}, "win-x64-portable": {…the standalone .exe…} } }
 * check(): GET the feed (20 s, never an error to the user), compare with package.json's version.
 * download(): fetch this platform's file to ~/Downloads, verify sha256 + size, reveal it. No silent install —
 * the user opens the DMG (or runs the installer / the new portable .exe) exactly as for a fresh install.
 *
 * TRANSPORT RULES: https on EVERY hop (a redirect is re-checked, so one 302 can't downgrade the channel to
 * http), and the sha256 is MANDATORY — a feed that omits it makes the update unavailable rather than
 * unverified. http is allowed only to loopback and only when the configured feed is itself a loopback http feed
 * (a self-hosted test feed, MINIMALL_UPDATE_FEED) — with the real feed, no hop may be http at all.
 */
const https = require('https');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const VERSION = require('../package.json').version;

const DEFAULT_FEED = 'https://eurobuddha.com/pandaapps/minimall-studio.json';
const CHECK_EVERY_MS = 6 * 3600_000;
const INSTALLED_EXE = 'minimallstudio.exe';   // build/installer.nsi installs the studio under this name
// With the real feed the installer comes from this repo's releases and nowhere else: exactly the asset
// build/publish-feed.sh writes for the platform row, under the tag of the version the feed announces.
const RELEASES = 'https://github.com/eurobuddha/minimall-core/releases/download/';
const ASSET = { 'mac-arm64': (v) => `miniMall-Studio-${v}-mac.dmg`, 'win-x64': (v) => `miniMall-Studio-${v}-Setup.exe`,
  'win-x64-portable': (v) => `miniMall-Studio-${v}.exe` };

let status = { checkedAt: 0, available: false, version: '', notes: '', date: '', file: '', sha256: '', size: 0, error: '', downloaded: '' };
let timer = null;

function feedUrl() { return (process.env.MINIMALL_UPDATE_FEED || '').trim() || DEFAULT_FEED; }
/** mac-arm64 | win-x64 (the NSIS install) | win-x64-portable (the standalone .exe) | linux-x64 (no build, never offered). */
function platformKey(platform = process.platform, arch = process.arch, execPath = process.execPath) {
  if (platform === 'darwin') return 'mac-' + (arch === 'arm64' ? 'arm64' : 'x64');
  if (platform === 'win32') return path.win32.basename(execPath).toLowerCase() === INSTALLED_EXE ? 'win-x64' : 'win-x64-portable';
  return 'linux-' + (arch === 'arm64' ? 'arm64' : 'x64');
}
/** semver-ish compare on the numeric dotted part: 1 if a > b, -1 if a < b, 0 if equal. */
function cmpVersion(a, b) {
  const pa = String(a || '').split(/[.-]/).map((x) => parseInt(x, 10)), pb = String(b || '').split(/[.-]/).map((x) => parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0, y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
const isLoopbackHttp = (u) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
/** https; http only to loopback, and only while the configured feed is itself loopback http. Anything else is refused. */
function schemeOk(u) {
  return u.protocol === 'https:' || (isLoopbackHttp(u) && isLoopbackHttp(new URL(feedUrl())));
}

/** The one installer URL the real feed may name for this platform and version ('' if there is none). */
function releaseAsset(key, version) {
  const v = String(version || '');
  // Digits and dots only, so the version cannot carry "/" or ".." into the path and walk out of this repo.
  return ASSET[key] && /^\d+(\.\d+)*$/.test(v) ? RELEASES + 'v' + v + '/' + ASSET[key](v) : '';
}
/** A loopback test feed may name any URL schemeOk allows; the real feed only this app's own release asset. */
function fileAllowed(file, key, version) {
  return isLoopbackHttp(new URL(feedUrl())) ? schemeOk(new URL(file)) : file === releaseAsset(key, version);
}

// GitHub serves a release asset from github.com and redirects it to release-assets.githubusercontent.com
// (objects.githubusercontent.com before that). Only those three hosts; raw. and the other user-content hosts
// serve anyone's files and are not release hosts.
const GITHUB_RELEASE_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const isGitHubHost = (u) => u.protocol === 'https:' && GITHUB_RELEASE_HOSTS.has(u.hostname);

/** githubOnly: every hop, each redirect included, must stay on a GitHub release host (the installer download).
 *  maxBytes > 0: abort as soon as the body grows past it (a feed's declared size), instead of buffering it all. */
function get(url, { timeout = 20000, maxRedirects = 5, maxBytes = 0, githubOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    // The scheme is checked on EVERY hop: a redirect is a new URL and gets the same check, so one 302 to
    // http:// cannot silently downgrade the feed (which is the whole update channel) or the installer.
    if (!schemeOk(u)) { reject(new Error('refusing a non-https update URL: ' + u.protocol + '//' + u.hostname)); return; }
    if (githubOnly && !isGitHubHost(u)) { reject(new Error('refusing a download hop off GitHub: ' + u.protocol + '//' + u.hostname)); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { headers: { 'User-Agent': 'miniMall-Studio/' + VERSION, Accept: '*/*' }, timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        // This runs in the response callback, outside the promise executor: a Location that is not a URL
        // ("https://exa mple.com/x") would throw past the promise and kill the studio. Reject instead.
        let next;
        try { next = new URL(res.headers.location, url).toString(); } catch (e) { return reject(new Error('bad redirect from the update host')); }
        return get(next, { timeout, maxRedirects: maxRedirects - 1, maxBytes, githubOnly }).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; let total = 0;
      res.on('data', (c) => {
        total += c.length; chunks.push(c);
        if (maxBytes > 0 && total > maxBytes) { req.destroy(); reject(new Error('size mismatch — the download is larger than the feed says; not saved')); }
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Read the feed and remember what it says. Never throws; the reason lands in status.error. */
async function check() {
  try {
    const url = feedUrl();
    if (!schemeOk(new URL(url))) throw new Error('the update feed must be https');
    const body = JSON.parse((await get(url)).toString('utf8'));
    const p = (body.platforms || {})[platformKey()] || {};
    const newer = cmpVersion(body.version, VERSION) > 0;
    // The hash is required HERE too: an update the download step will refuse is not an available update,
    // and offering it would put a dead "Update" button in front of the user.
    const hashed = /^[0-9a-f]{64}$/.test(String(p.sha256 || '').toLowerCase());
    // A hash proves only that the bytes match the feed; the URL pin is what keeps a bad feed row from
    // offering someone else's executable (another host, another GitHub owner, another asset).
    const pinned = !!p.file && fileAllowed(String(p.file), platformKey(), body.version);
    status = { checkedAt: Date.now(), available: newer && hashed && pinned, version: String(body.version || ''), notes: String(body.notes || ''), date: String(body.date || ''),
      file: String(p.file || ''), sha256: String(p.sha256 || '').toLowerCase(), size: Number(p.size || 0),
      error: newer && p.file && !pinned ? 'the feed names an installer that is not a miniMall Studio release asset: ' + String(p.file) : '',
      downloaded: status.downloaded && status.version === body.version ? status.downloaded : '' };
  } catch (e) {
    status = Object.assign({}, status, { checkedAt: Date.now(), error: (e && e.message) || String(e) });
  }
  return status;
}

/** Show the file in Finder / Explorer — revealed, never opened or run. Best effort: the path is reported either way. */
function reveal(file) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', ['-R', file]]
    : process.platform === 'win32' ? ['explorer.exe', ['/select,' + file]]
    : ['xdg-open', [path.dirname(file)]];
  execFile(cmd, args, () => {});   // explorer.exe exits 1 even on success; nothing to report
}

/** Download the platform file to ~/Downloads, verify sha256 + size, reveal it. Returns the path. */
async function download() {
  if (!status.available || !status.file) throw new Error('no update to download');
  // One snapshot for the whole download: the 6-hourly check() may replace `status` while bytes are arriving,
  // and the file must be verified against the row it was fetched for, not a newer one.
  const { file, sha256, size, version } = status;
  const u = new URL(file);
  if (!schemeOk(u) || !fileAllowed(file, platformKey(), version)) throw new Error('refusing a non-https download, or one that is not a miniMall Studio release asset');
  // The hash is MANDATORY: the Windows .exe files are unsigned, so for them the feed's sha256 is the only check
  // on the bytes (the mac DMG is also Developer ID signed and notarized, a second line of defence there).
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('the feed carries no sha256 for this platform — refusing to download');
  // The pinned URL is on github.com; its redirect must not be able to hand the download to another host either.
  // (A loopback test feed is exempt, as in fileAllowed.)
  const githubOnly = !isLoopbackHttp(new URL(feedUrl()));
  const buf = await get(file, { timeout: 15 * 60_000, maxBytes: size > 0 ? size : 0, githubOnly });
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== sha256) throw new Error('sha256 mismatch — the download does not match the feed; not saved');
  if (size > 0 && buf.length !== size) throw new Error('size mismatch — the download does not match the feed; not saved');
  const dir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(u.pathname) || ('miniMall-Studio-' + version));
  try {
    fs.writeFileSync(dest + '.part', buf);
    fs.renameSync(dest + '.part', dest);   // fails on Windows while an older copy of this file is open or running
  } catch (e) {
    try { fs.unlinkSync(dest + '.part'); } catch (_) { /* never written, or already gone */ }
    throw new Error('could not save ' + dest + ': ' + e.message);
  }
  if (status.version === version) status.downloaded = dest;
  module.exports.reveal(dest);
  return dest;
}

function start() {
  if (timer) return;
  setTimeout(() => check(), 8000).unref();
  timer = setInterval(() => check(), CHECK_EVERY_MS);
  timer.unref();
}
function current() { return Object.assign({ feed: feedUrl(), platform: platformKey(), running: VERSION }, status); }

module.exports = { check, download, start, current, reveal, cmpVersion, platformKey, releaseAsset, DEFAULT_FEED, VERSION };
