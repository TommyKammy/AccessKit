// Shared by the gateway's HTTP tests: a loopback server on @hono/node-server (tests only, ADR-059
// decision 2), a raw socket for exact request targets, headers and chunks, and the closed error body.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { createGateway as createUnmarked } from '../dist/index.js';
import { markRoute } from '../dist/mark.js';

/**
 * G1-03c (ADR-060 §2): createGateway with every route marked first, as @accesskit-js/gateway/facade marks the routes
 * it builds. The gateway's own checks of a route's fields still run (markRoute checks only its shape).
 * Options that are not a plain object with a routes array are passed on as they are.
 */
export const createGateway = (options) => createUnmarked(
  typeof options === 'object' && options !== null && Object.getPrototypeOf(options) === Object.prototype && Array.isArray(options.routes)
    ? { ...options, routes: options.routes.map((r) => markRoute(r)) } : options,
);

const servers = [];
after(() => { for (const s of servers) s.close(); });

export async function start(gateway) {
  const server = serve({ fetch: gateway.fetch, hostname: '127.0.0.1', port: 0 });
  servers.push(server);
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  return { port, base: `http://127.0.0.1:${port}` };
}

/**
 * Sends `head` (the request line and headers, without the blank line) and then each part, `gapMs`
 * apart, on one connection; resolves with the response once the server closes it or answers.
 */
export function raw(port, head, parts = [], { gapMs = 0, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = connect(port, '127.0.0.1');
    const chunks = [];
    let done = false;
    // A server that never answers fails the test here instead of holding it open (Node's own request
    // timeout is minutes).
    const timer = setTimeout(() => finish(), timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const text = Buffer.concat(chunks).toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      if (at < 0) return reject(new Error(`no response: ${JSON.stringify(text)}`));
      const [line, ...lines] = text.slice(0, at).split('\r\n');
      const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      const body = text.slice(at + 4);
      resolve({ status: Number(line.split(' ')[1]), headers, body, ms: performance.now() - started });
    };
    socket.on('data', (d) => {
      chunks.push(d);
      const text = Buffer.concat(chunks).toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      const length = /\r\ncontent-length: *(\d+)/i.exec(text.slice(0, at));
      if (at >= 0 && length !== null && text.length - at - 4 >= Number(length[1])) finish();
    });
    socket.on('error', () => {}); // a reset after an early answer
    socket.on('close', finish);
    socket.on('connect', async () => {
      socket.write(`${head}\r\n\r\n`);
      for (const p of parts) {
        if (gapMs > 0) await sleep(gapMs);
        if (done || socket.destroyed) return;
        socket.write(p);
      }
    });
  });
}

export const chunked = (pieces) => [...pieces.map((p) => `${Buffer.byteLength(p).toString(16)}\r\n${p}\r\n`), '0\r\n\r\n'];
export const errorBody = (code) => (b) => {
  const v = JSON.parse(b);
  assert.deepEqual(Object.keys(v).sort(), ['code', 'correlationId']);
  assert.equal(v.code, code);
  assert.match(v.correlationId, /^[A-Za-z0-9_-]{22}$/);
};
