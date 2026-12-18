'use strict';
/**
 * Minimal Server-Sent Events parser (text/event-stream). Feed it decoded text chunks in any
 * split; it calls onEvent({ event, data }) for every complete event. Comment lines (": ping")
 * are reported through onComment so the caller can treat them as a heartbeat.
 */
function createSseParser(onEvent, onComment) {
  let buffer = '';
  let eventName = '';
  let dataLines = [];

  function dispatch() {
    if (dataLines.length || eventName) onEvent({ event: eventName || 'message', data: dataLines.join('\n') });
    eventName = '';
    dataLines = [];
  }

  function line(text) {
    if (text === '') return dispatch();
    if (text.startsWith(':')) {
      if (onComment) onComment(text.slice(1).trim());
      return undefined;
    }
    const idx = text.indexOf(':');
    const field = idx === -1 ? text : text.slice(0, idx);
    let value = idx === -1 ? '' : text.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
    return undefined;
  }

  return {
    push(chunk) {
      buffer += chunk;
      // Guard against a misbehaving server: an event is a tiny pointer by design.
      if (buffer.length > 1024 * 1024) buffer = buffer.slice(-64 * 1024);
      let idx;
      while ((idx = buffer.search(/\r\n|\n|\r/)) !== -1) {
        // A lone trailing "\r" may be the first half of "\r\n": wait for more input.
        if (buffer[idx] === '\r' && idx === buffer.length - 1) break;
        const text = buffer.slice(0, idx);
        buffer = buffer.slice(idx + (buffer[idx] === '\r' && buffer[idx + 1] === '\n' ? 2 : 1));
        line(text);
      }
    },
  };
}

module.exports = { createSseParser };
