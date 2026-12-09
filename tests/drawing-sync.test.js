// tests/drawing-sync.test.js
// Trazos libres a través del servidor completo: creación, validación, almacenamiento,
// sincronización en tiempo real, snapshot para quien entra después y límite de 32 KB.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { buildStroke } from '../client/js/drawing.js';

let app, wsUrl;
const clients = new Set();

before(async () => {
  app = createApp({
    wsOptions: { joinTimeoutMs: 2000, heartbeatMs: 60_000, logger: { error: () => {} } },
    roomOptions: {
      limits: { maxRooms: 50, maxUsersPerRoom: 5, sessionRetentionMs: 300, emptyRoomMs: 600 },
      logger: { error: () => {} },
    },
  });
  await new Promise((r) => app.server.listen(0, r));
  wsUrl = `ws://127.0.0.1:${app.server.address().port}/ws`;
});

after(async () => {
  for (const c of clients) c.terminate();
  await app.close();
});

// Cliente de prueba: guarda los mensajes y permite esperar el siguiente de un tipo
const connect = () => new Promise((resolve, reject) => {
  const c = new WebSocket(wsUrl);
  clients.add(c);
  c.inbox = [];
  c.waiters = [];
  c.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const i = c.waiters.findIndex((w) => w.match(msg));
    if (i >= 0) c.waiters.splice(i, 1)[0].resolve(msg);
    else c.inbox.push(msg);
  });
  c.closed = new Promise((res) => c.on('close', (code) => { clients.delete(c); res(code); }));
  c.json = (obj) => c.send(JSON.stringify(obj));
  c.waitFor = (match, ms = 1500) => {
    const fn = typeof match === 'string' ? (m) => m.type === match : match;
    const i = c.inbox.findIndex(fn);
    if (i >= 0) return Promise.resolve(c.inbox.splice(i, 1)[0]);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('sin mensaje esperado a tiempo')), ms);
      c.waiters.push({ match: fn, resolve: (m) => { clearTimeout(t); res(m); } });
    });
  };
  c.on('open', () => resolve(c));
  c.on('error', reject);
});

const join = async (user, room) => {
  const c = await connect();
  c.json(room ? { type: 'join', user, create: false, room } : { type: 'join', user, create: true });
  const joined = await c.waitFor('joined');
  return { c, joined };
};

// Trazo creado con el mismo código que usa el cliente (buildStroke)
const strokeOp = (opId, elementId, points, strokeWidth = 4, baseVersion = 0) => {
  const built = buildStroke({ points, color: '#3366FF', strokeWidth });
  assert.equal(built.ok, true, built.message);
  return { opId, type: 'create', elementId, baseVersion, payload: { element: built.element } };
};

const LINE = [{ x: 100, y: 100 }, { x: 180, y: 130 }, { x: 260, y: 100 }];

test('un trazo se sincroniza a todos los participantes con autor y versión del servidor', async () => {
  const { c: a, joined: ja } = await join('Ana');
  const { c: b } = await join('Beto', ja.room);
  await a.waitFor((m) => m.type === 'presence' && m.users.length === 2);

  const op = strokeOp('op-stroke-1', 's-1', LINE, 8);
  a.json({ type: 'op', operation: op });
  const [accA, accB] = await Promise.all([a.waitFor('op:accepted'), b.waitFor('op:accepted')]);

  assert.deepEqual(accA, accB, 'todos reciben la misma operación');
  const { operation } = accB;
  assert.equal(operation.version, 1);
  assert.equal(operation.type, 'create');
  assert.equal(operation.payload.element.type, 'stroke');
  assert.equal(operation.payload.element.strokeWidth, 8);
  assert.deepEqual(operation.payload.element.points, op.payload.element.points, 'los puntos llegan sin pérdida');
  assert.equal(operation.author.name, 'Ana');
  a.close(); b.close();
});

test('quien entra después recibe el trazo en el snapshot de joined', async () => {
  const { c: a, joined: ja } = await join('Ana');
  a.json({ type: 'op', operation: strokeOp('op-stroke-2', 's-2', LINE, 2) });
  await a.waitFor('op:accepted');

  const { c: late, joined } = await join('Carla', ja.room);
  const el = joined.state.elements['s-2'];
  assert.ok(el, 'el snapshot incluye el trazo');
  assert.equal(el.type, 'stroke');
  assert.equal(el.strokeWidth, 2);
  assert.equal(el.points.length, 3);
  a.close(); late.close();
});

test('un trazo inválido se rechaza solo a quien lo envió', async () => {
  const { c: a, joined: ja } = await join('Ana');
  const { c: b } = await join('Beto', ja.room);
  await a.waitFor((m) => m.type === 'presence' && m.users.length === 2);
  b.inbox.length = 0;

  const bad = strokeOp('op-bad-1', 's-bad', LINE, 4);
  bad.payload.element.strokeWidth = 40; // fuera de 1..24: el cliente lo impediría, el servidor también
  a.json({ type: 'op', operation: bad });
  const rej = await a.waitFor('op:rejected');
  assert.equal(rej.opId, 'op-bad-1');
  assert.equal(rej.error.code, 'INVALID_STROKE');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(b.inbox.some((m) => m.type === 'op:accepted' || m.type === 'op:rejected'), false, 'Beto no recibe el rechazo');
  a.close(); b.close();
});

test('un trazo de 500 puntos y grosor 24 se acepta sin superar 32 KB por mensaje', async () => {
  const { c: a } = await join('Ana');
  const dense = Array.from({ length: 500 }, (_, i) => ({ x: 200 + i * 3, y: 300 + (i % 2) * 40 }));
  const op = strokeOp('op-big-1', 's-big', dense, 24);
  const message = JSON.stringify({ type: 'op', operation: op });
  assert.ok(Buffer.byteLength(message) < 32 * 1024, `mensaje de ${Buffer.byteLength(message)} bytes`);

  a.json({ type: 'op', operation: op });
  const acc = await a.waitFor('op:accepted');
  assert.equal(acc.operation.payload.element.points.length, 500);
  assert.equal(acc.operation.version, 1);
  // La conexión sigue viva: no hubo cierre 1009
  a.json({ type: 'cursor', x: 10, y: 10 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(a.readyState, WebSocket.OPEN);
  a.close();
});

test('mover y borrar un trazo se sincroniza a toda la sala', async () => {
  const { c: a, joined: ja } = await join('Ana');
  const { c: b } = await join('Beto', ja.room);
  await a.waitFor((m) => m.type === 'presence' && m.users.length === 2);

  a.json({ type: 'op', operation: strokeOp('op-m-0', 's-m', LINE, 4) });
  await b.waitFor('op:accepted');

  b.json({ type: 'op', operation: { opId: 'op-m-1', type: 'move', elementId: 's-m', payload: { x: 500, y: 400 }, baseVersion: 1 } });
  const moved = await a.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === 'op-m-1');
  assert.equal(moved.operation.version, 2);
  assert.equal(moved.operation.payload.x, 500);

  a.json({ type: 'op', operation: { opId: 'op-m-2', type: 'delete', elementId: 's-m', payload: {}, baseVersion: 2 } });
  const deleted = await b.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === 'op-m-2');
  assert.deepEqual(deleted.operation.type, 'delete');
  a.close(); b.close();
});
