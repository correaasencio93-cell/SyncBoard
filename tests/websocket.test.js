// tests/websocket.test.js
// Pruebas de la capa de conexión (server/websocket.js) con clientes ws reales.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { attachWebSocket, CLOSE_CODES } from '../server/websocket.js';

let server, ws, url;
const calls = [];

// Handlers falsos que hacen el papel de rooms.js
const handlers = {
  join: (conn, msg) => {
    calls.push(['join', msg]);
    if (msg.user === 'Falla') throw new Error('fallo simulado');
    conn.markJoined({ userId: 'u-1', name: msg.user });
    conn.send({ type: 'joined', userId: 'u-1' });
  },
  op: (conn, msg) => calls.push(['op', msg]),
  resync: (conn, msg) => calls.push(['resync', msg]),
  cursor: (conn, msg) => calls.push(['cursor', msg]),
  close: (conn) => calls.push(['close', conn.session.userId]),
};

before(async () => {
  server = http.createServer();
  // logger silencioso: los errores de estas pruebas son provocados a propósito
  const errors = [];
  ws = attachWebSocket(server, {
    handlers, joinTimeoutMs: 300, heartbeatMs: 60_000,
    logger: { error: (...args) => errors.push(args) },
  });
  await new Promise((r) => server.listen(0, r));
  url = `ws://127.0.0.1:${server.address().port}/ws`;
});

after(async () => {
  await ws.close();
  await new Promise((r) => server.close(r));
});

// Cliente de prueba: abre la conexión y permite esperar el siguiente mensaje o el cierre
const connect = () => new Promise((resolve, reject) => {
  const client = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  client.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const w = waiters.shift();
    w ? w(msg) : inbox.push(msg);
  });
  client.next = (ms = 1000) => new Promise((res, rej) => {
    if (inbox.length) return res(inbox.shift());
    const t = setTimeout(() => rej(new Error('sin mensaje a tiempo')), ms);
    waiters.push((m) => { clearTimeout(t); res(m); });
  });
  client.closed = new Promise((res) => client.on('close', (code, reason) => res({ code, reason: reason.toString() })));
  client.sendJson = (obj) => client.send(JSON.stringify(obj));
  client.on('open', () => resolve(client));
  client.on('error', reject);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('rechaza mensajes antes del join con NOT_JOINED, aunque estén mal formados', async () => {
  const c = await connect();
  c.sendJson({ type: 'cursor', x: 1, y: 1 });
  assert.equal((await c.next()).error.code, 'NOT_JOINED');
  c.sendJson({ type: 'op', operation: {} });
  assert.equal((await c.next()).error.code, 'NOT_JOINED');
  c.close();
});

test('JSON inválido → MALFORMED_MESSAGE; tipo desconocido → UNKNOWN_MESSAGE', async () => {
  const c = await connect();
  c.send('{roto');
  assert.equal((await c.next()).error.code, 'MALFORMED_MESSAGE');
  c.sendJson({ type: 'snapshot' });
  assert.equal((await c.next()).error.code, 'UNKNOWN_MESSAGE');
  c.close();
});

test('join válido llega al handler y después se aceptan op, resync y cursor', async () => {
  calls.length = 0;
  const c = await connect();
  c.sendJson({ type: 'join', user: 'Jean', create: true });
  assert.equal((await c.next()).type, 'joined');

  c.sendJson({ type: 'op', operation: { opId: 'op-1', type: 'move', elementId: 'e', payload: { x: 1, y: 1 }, baseVersion: 0, author: 'x' } });
  c.sendJson({ type: 'resync', requestId: 'rs-1' });
  c.sendJson({ type: 'cursor', x: 10, y: 20 });
  c.sendJson({ type: 'cursor', x: 99999, y: 20 }); // se descarta sin responder
  await sleep(100);

  assert.deepEqual(calls.map(([t]) => t), ['join', 'op', 'resync', 'cursor']);
  assert.equal(calls[1][1].operation.author, undefined); // el servidor quitó author
  c.close();
  await c.closed;
  await sleep(50);
  assert.deepEqual(calls.at(-1), ['close', 'u-1']);
});

test('un segundo join en la misma conexión se rechaza', async () => {
  const c = await connect();
  c.sendJson({ type: 'join', user: 'Jean', create: true });
  await c.next();
  c.sendJson({ type: 'join', user: 'Jean', create: true });
  assert.equal((await c.next()).error.code, 'MALFORMED_MESSAGE');
  c.close();
});

test('sin join a tiempo, el servidor cierra con 4000 JOIN_TIMEOUT', async () => {
  const c = await connect();
  const { code, reason } = await c.closed;
  assert.equal(code, CLOSE_CODES.JOIN_TIMEOUT);
  assert.equal(reason, 'JOIN_TIMEOUT');
});

test('un join inválido no detiene el límite de tiempo', async () => {
  const c = await connect();
  c.sendJson({ type: 'join', user: '', create: true });
  assert.equal((await c.next()).error.code, 'INVALID_USERNAME');
  assert.equal((await c.closed).code, CLOSE_CODES.JOIN_TIMEOUT);
});

test('una excepción en un handler responde INTERNAL_ERROR y el servidor sigue vivo', async () => {
  const c = await connect();
  c.sendJson({ type: 'join', user: 'Falla', create: true });
  const msg = await c.next();
  assert.equal(msg.error.code, 'INTERNAL_ERROR');
  assert.equal(msg.error.message, 'Error interno del servidor'); // sin detalles internos
  c.close();

  const d = await connect();
  d.sendJson({ type: 'join', user: 'Jean', create: true });
  assert.equal((await d.next()).type, 'joined');
  d.close();
});

test('mensajes de más de 32 KB cierran la conexión (código 1009)', async () => {
  const c = await connect();
  c.send('x'.repeat(33 * 1024));
  assert.equal((await c.closed).code, 1009);
});

test('rutas distintas de /ws se rechazan', async () => {
  const bad = new WebSocket(url.replace('/ws', '/otra'));
  const err = await new Promise((res) => bad.on('error', res));
  assert.match(err.message, /400/);
});

test('getStats cuenta conexiones y errores de protocolo', async () => {
  await sleep(50);
  const stats = ws.getStats();
  assert.equal(stats.connected, 0);
  assert.equal(stats.joined, 0);
  assert.ok(stats.protocolErrors >= 4);
  assert.ok(stats.droppedCursors >= 1);
});
