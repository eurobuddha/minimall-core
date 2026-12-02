'use strict';
/*
 * node --test test/updater-test.js — guards on miniMall Studio's own update channel.
 * Ported from minimaCore Desktop's scripts/updater-test.cjs: this is the one path that puts an executable in
 * front of the user, so a redirect must not downgrade the transfer to http, and a feed without a sha256 must
 * never produce an unverified installer in ~/Downloads (the mac build is ad-hoc signed, the .exe files unsigned).
 * No network: http/https .get are stubbed. HOME points at a temp dir, so ~/Downloads is throwaway.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mms-upd-'));
process.env.HOME = HOME; process.env.USERPROFILE = HOME;
delete process.env.MINIMALL_UPDATE_FEED;
const updater = require('../src/updater');
const revealed = [];
updater.reveal = (p) => revealed.push(p);   // never open Finder / Explorer from a test

const realHttpGet = http.get, realHttpsGet = https.get;
/** routes: { "https://host/path": {status, headers, body, delay} } — anything unrouted 404s; delay (ms) holds the body back. */
function stubGet(routes) {
  const make = () => (u, opts, cb) => {
    const r = routes[u.toString()] || { status: 404, body: '' };
    const res = new EventEmitter();
    res.statusCode = r.status || 200; res.headers = r.headers || {}; res.resume = () => {};
    const req = new EventEmitter(); req.destroy = () => {};
    setImmediate(() => {
      cb(res);
      const send = () => { if (r.body != null && r.body.length) res.emit('data', Buffer.from(r.body)); res.emit('end'); };
      if (r.delay) setTimeout(send, r.delay); else setImmediate(send);
    });
    return req;
  };
  http.get = make(); https.get = make();
}
function restore() { http.get = realHttpGet; https.get = realHttpsGet; }

const FEED = updater.DEFAULT_FEED;
// This platform's own release asset for 9.9.9 (macOS and Windows; there is no Linux build to pin to).
const ASSET = updater.releaseAsset(updater.platformKey(), '9.9.9');
const ASSET_NAME = ASSET.split('/').pop();
const PAYLOAD = Buffer.from('pretend this is a dmg');
const GOOD_SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');
const feed = (row, version = '9.9.9') => JSON.stringify({ app: 'miniMall Studio', version, notes: 'n', date: '2026-01-01',
  platforms: { [updater.platformKey()]: row } });

test('the feed is minimall-studio.json on the store host, over https', () => {
  assert.strictEqual(FEED, 'https://eurobuddha.com/pandaapps/minimall-studio.json');
});

test('platform rows: mac-arm64, the installed Windows build, the portable Windows build', () => {
  assert.strictEqual(updater.platformKey('darwin', 'arm64', '/Applications/miniMall Studio.app/Contents/MacOS/minimerch-studio'), 'mac-arm64');
  assert.strictEqual(updater.platformKey('win32', 'x64', 'C:\\Users\\a b\\AppData\\Local\\miniMall Studio\\miniMallStudio.exe'), 'win-x64');
  assert.strictEqual(updater.platformKey('win32', 'x64', 'C:\\Users\\a\\Downloads\\miniMall-Studio-0.1.4.exe'), 'win-x64-portable');
});

test('versions compare numerically, not as text', () => {
  assert.strictEqual(updater.cmpVersion('0.1.10', '0.1.9'), 1);
  assert.strictEqual(updater.cmpVersion('0.1.4', '0.1.4'), 0);
  assert.strictEqual(updater.cmpVersion('0.1.3', '0.1.4'), -1);
  assert.strictEqual(updater.cmpVersion('', updater.VERSION), -1);
});

test('the running version is package.json\'s', () => {
  assert.strictEqual(updater.current().running, require('../package.json').version);
});

test('a feed row with no sha256 is NOT offered as an available update', async () => {
  stubGet({ [FEED]: { body: feed({ file: ASSET, size: PAYLOAD.length }) } });
  try {
    const s = await updater.check();
    assert.strictEqual(s.error, '', 'the feed itself parsed fine');
    assert.strictEqual(s.version, '9.9.9');
    assert.strictEqual(s.available, false, 'an update we would refuse to download is not "available"');
    await assert.rejects(() => updater.download(), /no update to download|no sha256/);
  } finally { restore(); }
});

test('the same or an older version is not an update', async () => {
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }, updater.VERSION) } });
  try { assert.strictEqual((await updater.check()).available, false); } finally { restore(); }
});

test('a hashed update downloads to ~/Downloads, verifies and is revealed', async () => {
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [ASSET]: { body: PAYLOAD } });
  try {
    const s = await updater.check();
    assert.strictEqual(s.available, true);
    const dest = await updater.download();
    assert.strictEqual(dest, path.join(HOME, 'Downloads', ASSET_NAME));
    assert.deepStrictEqual(fs.readFileSync(dest), PAYLOAD);
    assert.ok(!fs.existsSync(dest + '.part'), 'the .part file was renamed away');
    assert.deepStrictEqual(revealed, [dest], 'revealed, once');
    assert.strictEqual(updater.current().downloaded, dest);
  } finally { restore(); }
});

test('a wrong sha256 is refused and nothing is saved', async () => {
  fs.rmSync(path.join(HOME, 'Downloads'), { recursive: true, force: true });
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: 'f'.repeat(64), size: PAYLOAD.length }) }, [ASSET]: { body: PAYLOAD } });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /sha256 mismatch/);
    assert.ok(!fs.existsSync(path.join(HOME, 'Downloads', ASSET_NAME)));
  } finally { restore(); }
});

test('a size that disagrees with the feed is refused', async () => {
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length + 999 }) }, [ASSET]: { body: PAYLOAD } });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /size mismatch/);
  } finally { restore(); }
});

test('a redirect to http:// cannot downgrade the transfer', async () => {
  const INSECURE = 'http://evil.example/miniMall-Studio-9.9.9-mac.dmg';
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: INSECURE }, body: '' },
    [INSECURE]: { body: PAYLOAD },
  });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /non-https/, 'one 302 must not turn the update channel into plaintext');
  } finally { restore(); }
});

test('an http:// file url in the feed is refused', async () => {
  const INSECURE = 'http://evil.example/miniMall-Studio-9.9.9-mac.dmg';
  stubGet({ [FEED]: { body: feed({ file: INSECURE, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [INSECURE]: { body: PAYLOAD } });
  try {
    assert.strictEqual((await updater.check()).available, false, 'not this repo\'s release asset, so not offered');
    await assert.rejects(() => updater.download(), /no update to download/);
  } finally { restore(); }
});

test('the live feed\'s rows (0.1.5, as published) are exactly the pinned release assets', () => {
  // From https://eurobuddha.com/pandaapps/minimall-studio.json on 2026-12-02.
  const R = 'https://github.com/eurobuddha/minimall-core/releases/download/v0.1.5/';
  assert.strictEqual(updater.releaseAsset('mac-arm64', '0.1.5'), R + 'miniMall-Studio-0.1.5-mac.dmg');
  assert.strictEqual(updater.releaseAsset('win-x64', '0.1.5'), R + 'miniMall-Studio-0.1.5-Setup.exe');
  assert.strictEqual(updater.releaseAsset('win-x64-portable', '0.1.5'), R + 'miniMall-Studio-0.1.5.exe');
  assert.strictEqual(updater.releaseAsset('linux-x64', '0.1.5'), '', 'no Linux build, nothing to offer');
  assert.strictEqual(updater.releaseAsset('mac-arm64', '9.9.9/../../../x'), '', 'a version cannot carry a path');
});

for (const [why, file] of [
  ['another host', 'https://evil.example/eurobuddha/minimall-core/releases/download/v9.9.9/' + ASSET_NAME],
  ['another GitHub owner', 'https://github.com/someone-else/minimall-core/releases/download/v9.9.9/' + ASSET_NAME],
  ['another repo of the same owner', 'https://github.com/eurobuddha/minimaDesk/releases/download/v9.9.9/' + ASSET_NAME],
  ['the wrong asset name', ASSET.replace(ASSET_NAME, 'miniMall-Studio-9.9.9-evil.dmg')],
  ['another version\'s tag', ASSET.replace('/v9.9.9/', '/v0.1.5/')],
  ['a path that walks out of the repo', 'https://github.com/eurobuddha/minimall-core/releases/download/v9.9.9/../../../../someone-else/x/releases/download/v9.9.9/' + ASSET_NAME],
]) {
  test('a hashed feed row on ' + why + ' is not offered and cannot be downloaded', async () => {
    stubGet({ [FEED]: { body: feed({ file, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [file]: { body: PAYLOAD } });
    try {
      const s = await updater.check();
      assert.strictEqual(s.available, false);
      assert.match(s.error, /not a miniMall Studio release asset/);
      await assert.rejects(() => updater.download(), /no update to download/);
    } finally { restore(); }
  });
}

test('a download redirect to a non-GitHub host is refused, even over https with the right bytes', async () => {
  const OFF = 'https://evil.example/' + ASSET_NAME;
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: OFF }, body: '' },
    [OFF]: { body: PAYLOAD },
  });
  try {
    assert.strictEqual((await updater.check()).available, true);
    await assert.rejects(() => updater.download(), /off GitHub/);
  } finally { restore(); }
});

test('a download redirect to GitHub\'s own asset host (*.githubusercontent.com) is followed', async () => {
  const CDN = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/' + ASSET_NAME + '?sig=x';
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: CDN }, body: '' },
    [CDN]: { body: PAYLOAD },
  });
  try {
    await updater.check();
    assert.deepStrictEqual(fs.readFileSync(await updater.download()), PAYLOAD);
  } finally { restore(); }
});

test('raw.githubusercontent.com (anyone\'s repository files) is not a release host', async () => {
  const RAW = 'https://raw.githubusercontent.com/someone-else/x/main/' + ASSET_NAME;
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: RAW }, body: '' },
    [RAW]: { body: PAYLOAD },
  });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /off GitHub/);
  } finally { restore(); }
});

test('a lookalike host (githubusercontent.com.evil.example) is not GitHub', async () => {
  const FAKE = 'https://objects.githubusercontent.com.evil.example/' + ASSET_NAME;
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: FAKE }, body: '' },
    [FAKE]: { body: PAYLOAD },
  });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /off GitHub/);
  } finally { restore(); }
});

test('with the real feed, a redirect to http://127.0.0.1 is refused too (loopback http is for a loopback feed only)', async () => {
  const LOOP = 'http://127.0.0.1:3456/miniMall-Studio-9.9.9-mac.dmg';
  stubGet({
    [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) },
    [ASSET]: { status: 302, headers: { location: LOOP }, body: '' },
    [LOOP]: { body: PAYLOAD },
  });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /non-https/);
  } finally { restore(); }
});

test('a body larger than the feed\'s size is aborted, not buffered and saved', async () => {
  const BIG = Buffer.alloc(PAYLOAD.length + 1000, 7);
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [ASSET]: { body: BIG } });
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /larger than the feed says/);
  } finally { restore(); }
});

test('a feed re-check during a download does not change what the file is verified against', async () => {
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [ASSET]: { body: PAYLOAD, delay: 50 } });
  try {
    await updater.check();
    const pending = updater.download();   // its request is already out, against the row above
    stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: 'f'.repeat(64), size: 3 }, '9.9.10') } });
    assert.strictEqual((await updater.check()).version, '9.9.10', 'the re-check landed before the bytes did');
    const dest = await pending;
    assert.deepStrictEqual(fs.readFileSync(dest), PAYLOAD);
    assert.strictEqual(updater.current().downloaded, '', 'the 9.9.9 file is not reported as the 9.9.10 download');
  } finally { restore(); }
});

test('a failed rename leaves no .part file behind', async () => {
  const realRename = fs.renameSync;
  stubGet({ [FEED]: { body: feed({ file: ASSET, sha256: GOOD_SHA, size: PAYLOAD.length }) }, [ASSET]: { body: PAYLOAD } });
  fs.renameSync = () => { throw new Error('EBUSY: resource busy or locked'); };
  try {
    await updater.check();
    await assert.rejects(() => updater.download(), /could not save .*EBUSY/);
    assert.ok(!fs.existsSync(path.join(HOME, 'Downloads', ASSET_NAME + '.part')));
  } finally { fs.renameSync = realRename; restore(); }
});

test('a feed host redirecting to an unparseable Location is a failed check, not a crashed studio (real local server)', { timeout: 5000 }, async (t) => {
  // Before the fix the throw escaped the promise: the studio process died, and here check() never settled.
  // The timeout turns that into a failure, and the cleanup runs from t.after so a hung check cannot hang the run.
  const server = http.createServer((req, res) => { res.writeHead(302, { Location: 'https://exa mple.com/x' }); res.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  process.env.MINIMALL_UPDATE_FEED = 'http://127.0.0.1:' + server.address().port + '/minimall-studio.json';
  t.after(() => { delete process.env.MINIMALL_UPDATE_FEED; server.close(); });
  const s = await updater.check();
  assert.strictEqual(s.error, 'bad redirect from the update host');   // (a failed check keeps the last good answer, as before)
});

test('an unreachable feed never throws — the reason is kept for the Updates card', async () => {
  stubGet({});
  try {
    const s = await updater.check();
    assert.ok(s.checkedAt > 0);
    assert.strictEqual(s.error, 'HTTP 404');
  } finally { restore(); }
});

test.after(() => { fs.rmSync(HOME, { recursive: true, force: true }); });
