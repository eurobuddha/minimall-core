'use strict';
// Which requests the studio server will act on. It is bound to loopback, but any web page the user has open can
// still send requests to http://localhost:3456, and a DNS-rebound name can even look same-origin to the browser.
//   loopbackHost:   the Host header names this machine (stops a rebound evil.example:3456).
//   fromStudioPage: also carries X-MiniMall-Studio: 1 — a custom header forces a CORS preflight this server never
//                   answers, so only the studio's own page can send it. Required on every request that acts
//                   (build, update check, update download); plain links (/api/download/…) get the Host check.

function loopbackHost(req) {
  return /^(localhost|127\.0\.0\.1):\d+$/.test(String((req.headers || {}).host || ''));
}
function fromStudioPage(req) {
  return loopbackHost(req) && (req.headers || {})['x-minimall-studio'] === '1';
}

module.exports = { loopbackHost, fromStudioPage };
