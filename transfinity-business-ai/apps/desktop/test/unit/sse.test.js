'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSseParser } = require('../../src/shared/sse');

function collect(chunks) {
  const events = [];
  const comments = [];
  const p = createSseParser((e) => events.push(e), (c) => comments.push(c));
  for (const c of chunks) p.push(c);
  return { events, comments };
}

test('parses named events with JSON data', () => {
  const { events } = collect(['event: ready\ndata: {"ok":true}\n\nevent: notification\ndata: {"id":"1"}\n\n']);
  assert.deepEqual(events, [{ event: 'ready', data: '{"ok":true}' }, { event: 'notification', data: '{"id":"1"}' }]);
});

test('handles any chunk boundary, CRLF and heartbeats', () => {
  const stream = 'event: approval.updated\r\ndata: {"id":"a","status":"pending"}\r\n\r\n: ping\n\ndata: plain\n\n';
  for (let size = 1; size <= stream.length; size++) {
    const chunks = [];
    for (let i = 0; i < stream.length; i += size) chunks.push(stream.slice(i, i + size));
    const { events, comments } = collect(chunks);
    assert.deepEqual(events, [{ event: 'approval.updated', data: '{"id":"a","status":"pending"}' }, { event: 'message', data: 'plain' }], `chunk size ${size}`);
    assert.deepEqual(comments, ['ping']);
  }
});

test('joins multi-line data and ignores unknown fields; incomplete events are not dispatched', () => {
  const { events } = collect(['id: 7\nretry: 100\ndata: a\ndata: b\n\nevent: half\ndata: x\n']);
  assert.deepEqual(events, [{ event: 'message', data: 'a\nb' }]);
});
