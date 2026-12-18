'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseServerUrl, buildWebUrl, isAllowedExternalUrl, isSafeWebPath, safeNotificationPath, isLocalHost } = require('../../src/shared/urls');

test('parseServerUrl accepts bare origins and normalises them', () => {
  assert.deepEqual(parseServerUrl('http://127.0.0.1:4000'), { ok: true, origin: 'http://127.0.0.1:4000', local: true, insecure: false });
  assert.deepEqual(parseServerUrl(' https://ai.example.com/ '), { ok: true, origin: 'https://ai.example.com', local: false, insecure: false });
  assert.equal(parseServerUrl('http://localhost:3000').local, true);
  assert.equal(parseServerUrl('http://[::1]:4000').local, true);
});

test('parseServerUrl flags a remote http server as insecure (warn, not block)', () => {
  const r = parseServerUrl('http://ai.example.com');
  assert.equal(r.ok, true);
  assert.equal(r.insecure, true);
  assert.equal(parseServerUrl('http://192.168.1.20:4000').insecure, true);
  assert.equal(parseServerUrl('https://192.168.1.20:4000').insecure, false);
});

test('parseServerUrl rejects everything that is not a plain http(s) origin', () => {
  for (const bad of ['', '   ', 'ai.example.com', 'ftp://example.com', 'file:///C:/Windows', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://example.com/api', 'https://example.com/?x=1', 'https://example.com/#frag', 'https://', null, 42, 'x'.repeat(400)]) {
    assert.equal(parseServerUrl(bad).ok, false, `should reject ${String(bad).slice(0, 40)}`);
  }
});

test('isLocalHost does not treat look-alike hosts as local', () => {
  assert.equal(isLocalHost('127.0.0.1'), true);
  assert.equal(isLocalHost('127.0.0.1.evil.com'), false);
  assert.equal(isLocalHost('localhost.evil.com'), false);
  assert.equal(isLocalHost('app.localhost'), true);
});

test('isSafeWebPath only accepts plain absolute paths', () => {
  for (const ok of ['/app/dashboard', '/app/approvals?id=0b1c-22&tab=outbox', '/app/departments/hr']) assert.equal(isSafeWebPath(ok), true, ok);
  for (const bad of ['', 'app/dashboard', '//evil.com/x', '/\\evil.com', '/app/../../etc', 'https://evil.com', '/app/ x', '/app/\nx', '/app/<script>', null, {}]) assert.equal(isSafeWebPath(bad), false, String(bad));
});

test('buildWebUrl stays on the configured web origin', () => {
  assert.equal(buildWebUrl('http://localhost:3000', '/app/dashboard'), 'http://localhost:3000/app/dashboard');
  assert.equal(buildWebUrl('https://ai.example.com', '/app/approvals?id=abc'), 'https://ai.example.com/app/approvals?id=abc');
  assert.equal(buildWebUrl('http://localhost:3000', '//evil.com/app'), null);
  assert.equal(buildWebUrl('http://localhost:3000', 'https://evil.com/app'), null);
  assert.equal(buildWebUrl('not a url', '/app/dashboard'), null);
  assert.equal(buildWebUrl('file:///C:/', '/app/dashboard'), null);
});

test('isAllowedExternalUrl allows only http(s) URLs on the configured web origin', () => {
  const web = 'https://ai.example.com';
  assert.equal(isAllowedExternalUrl('https://ai.example.com/app/dashboard', web), true);
  assert.equal(isAllowedExternalUrl('https://ai.example.com:443/app', web), true);
  for (const bad of [
    'http://ai.example.com/app/dashboard', // other scheme = other origin
    'https://ai.example.com.evil.com/app',
    'https://evil.com/?next=https://ai.example.com',
    'https://ai.example.com@evil.com/',
    'https://user:pw@ai.example.com/app',
    'https://ai.example.com:8443/app',
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'ms-settings:privacy',
    'cmd.exe /c calc',
    '\\\\server\\share\\x.exe',
    '',
    null,
  ]) {
    assert.equal(isAllowedExternalUrl(bad, web), false, `should refuse ${bad}`);
  }
  assert.equal(isAllowedExternalUrl('https://ai.example.com/app', 'garbage'), false);
});

test('safeNotificationPath accepts only /app/ links from the server', () => {
  assert.equal(safeNotificationPath('/app/approvals?id=1'), '/app/approvals?id=1');
  assert.equal(safeNotificationPath('/app/reports'), '/app/reports');
  assert.equal(safeNotificationPath('/admin'), null);
  assert.equal(safeNotificationPath('https://evil.com/app/'), null);
  assert.equal(safeNotificationPath('//evil.com/app/'), null);
  assert.equal(safeNotificationPath(null), null);
});
