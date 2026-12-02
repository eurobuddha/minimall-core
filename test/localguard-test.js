'use strict';
// node --test test/localguard-test.js — which requests the studio server acts on (src/localguard.js).
const test = require('node:test');
const assert = require('node:assert');
const { loopbackHost, fromStudioPage } = require('../src/localguard');

const req = (headers) => ({ headers });

test('the studio page itself: loopback Host + the header', () => {
  assert.strictEqual(fromStudioPage(req({ host: 'localhost:3456', 'x-minimall-studio': '1' })), true);
  assert.strictEqual(fromStudioPage(req({ host: '127.0.0.1:3456', 'x-minimall-studio': '1' })), true);
});

test('no header: another web page posting to localhost is refused', () => {
  assert.strictEqual(fromStudioPage(req({ host: 'localhost:3456' })), false);
  assert.strictEqual(fromStudioPage(req({ host: 'localhost:3456', 'x-minimall-studio': 'true' })), false);
});

test('a DNS-rebound name is refused even with the header', () => {
  assert.strictEqual(fromStudioPage(req({ host: 'evil.example:3456', 'x-minimall-studio': '1' })), false);
  assert.strictEqual(fromStudioPage(req({ host: 'localhost.evil.example:3456', 'x-minimall-studio': '1' })), false);
  assert.strictEqual(fromStudioPage(req({ 'x-minimall-studio': '1' })), false, 'no Host at all');
});

test('loopbackHost alone (plain links such as /api/download/…)', () => {
  assert.strictEqual(loopbackHost(req({ host: 'localhost:3456' })), true);
  assert.strictEqual(loopbackHost(req({ host: 'evil.example:3456' })), false);
  assert.strictEqual(loopbackHost(req({ host: '127.0.0.1' })), false, 'the studio is always reached with its port');
  assert.strictEqual(loopbackHost({}), false);
});
