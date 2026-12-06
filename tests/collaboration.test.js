// tests/collaboration.test.js
// Pruebas de integración: servidor completo (HTTP + ws + salas + RxJS + core)
// con varios clientes WebSocket reales. Tiempos acortados para que corran rápido.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';

const RETENTION_MS = 300;
const EMPTY_ROOM_MS = 600;
let app, baseUrl, wsUrl;
const clients = new Set();

before(async () => {
  app = createApp({
    wsOptions: { joinTimeoutMs: 2000, heartbeatMs: 60_000, logger: { error: () => {} } },
    roomOptions: {
      limits: { maxRooms: 50, maxUsersPerRoom: 3, sessionRetentionMs: RETENTION_MS, emptyRoomMs: EMPTY_ROOM_MS },
      logger: { error: () => {} },
    },
  });
  await new Promise((r) => app.server.listen(0, r));
  const { port } = app.server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
});

after(async () => {
  for (const c of clients) c.terminate();
  await app.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cliente de prueba: guarda todos los mensajes y permite esperar uno por tipo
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
  c.closed = new Promise((res) => c.on('close', (code, reason) => { clients.delete(c); res({ code, reason: reason.toString() }); }));
  c.json = (obj) => c.send(JSON.stringify(obj));
  // Espera el siguiente mensaje que cumpla la condición (o del tipo indicado)
  c.waitFor = (match, ms = 1500) => {
    const fn = typeof match === 'string' ? (m) => m.type === match : match;
    const i = c.inbox.findIndex(fn);
    if (i >= 0) return Promise.resolve(c.inbox.splice(i, 1)[0]);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`sin mensaje esperado a tiempo`)), ms);
      c.waiters.push({ match: fn, resolve: (m) => { clearTimeout(t); res(m); } });
    });
  };
  c.drain = () => { c.inbox.length = 0; };
  c.on('open', () => resolve(c));
  c.on('error', reject);
});

const join = async (user, room, sessionToken) => {
  const c = await connect();
  c.json(room ? { type: 'join', user, create: false, room, ...(sessionToken && { sessionToken }) }
    : { type: 'join', user, create: true });
  const joined = await c.waitFor('joined');
  return { c, joined };
};

const note = (opId, id, baseVersion = 0) => ({
  opId, type: 'create', elementId: id, baseVersion,
  payload: { element: { type: 'note', x: 10, y: 10, width: 100, height: 80, color: '#FFE08A' } },
});

test('crear sala: joined con código, sesión, snapshot inicial y presencia', async () => {
  const { c, joined } = await join('Tamara');
  assert.match(joined.room, /^[A-Z0-9]{6}$/);
  assert.match(joined.userId, /^u-[0-9a-f]{8}$/);
  assert.equal(joined.sessionToken.length, 24);
  assert.equal(joined.resumed, false);
  assert.deepEqual(joined.state, { version: 0, elements: {}, history: [] });
  assert.deepEqual(joined.users, [{ userId: joined.userId, name: 'Tamara', color: '#E4572E' }]);
  const presence = await c.waitFor('presence');
  assert.equal(presence.users.length, 1);
  c.close();
});

test('dos usuarios: presencia, op:accepted a toda la sala y rechazo solo al emisor', async () => {
  const { c: a, joined: ja } = await join('Tamara');
  const { c: b, joined: jb } = await join('Jean', ja.room);
  assert.equal(jb.users.length, 2);
  assert.notEqual(jb.users[0].color, jb.users[1].color);
  const presenceA = await a.waitFor((m) => m.type === 'presence' && m.users.length === 2);
  assert.equal(presenceA.users[1].name, 'Jean');

  // B crea una nota: ambos reciben la misma operación aceptada
  b.json({ type: 'op', operation: { ...note('op-1', 'e-1'), author: { userId: 'falso', name: 'x' } } });
  const [accA, accB] = await Promise.all([a.waitFor('op:accepted'), b.waitFor('op:accepted')]);
  assert.deepEqual(accA, accB);
  assert.equal(accA.operation.version, 1);
  assert.deepEqual(accA.operation.author, { userId: jb.userId, name: 'Jean' }); // el servidor pone el autor
  assert.equal(typeof accA.operation.timestamp, 'number');

  // A mueve un elemento que no existe: solo A recibe el rechazo
  a.drain(); b.drain();
  a.json({ type: 'op', operation: { opId: 'op-2', type: 'move', elementId: 'nada', payload: { x: 1, y: 1 }, baseVersion: 1 } });
  const rej = await a.waitFor('op:rejected');
  assert.equal(rej.opId, 'op-2');
  assert.equal(rej.error.code, 'ELEMENT_NOT_FOUND');
  await sleep(50);
  assert.equal(b.inbox.length, 0);

  // Duplicado e id reutilizado
  b.json({ type: 'op', operation: note('op-1', 'e-1') });
  assert.equal((await b.waitFor('op:rejected')).error.code, 'DUPLICATE_OP');
  b.json({ type: 'op', operation: note('op-1', 'e-otro') });
  assert.equal((await b.waitFor('op:rejected')).error.code, 'OPID_REUSED');

  a.close(); b.close();
});

test('resync: state con el mismo requestId, results y registryFloor', async () => {
  const { c, joined } = await join('Jean');
  c.json({ type: 'op', operation: note('op-r1', 'e-1') });
  await c.waitFor('op:accepted');
  c.json({ type: 'resync', requestId: 'rs-7', pendingOpIds: ['op-r1', 'op-r2'] });
  const st = await c.waitFor('state');
  assert.equal(st.requestId, 'rs-7');
  assert.equal(st.state.version, 1);
  assert.deepEqual(st.results, [
    { opId: 'op-r1', status: 'accepted', version: 1 },
    { opId: 'op-r2', status: 'not_accepted' },
  ]);
  assert.equal(st.registryFloor, 0);
  assert.ok(joined.room);
  c.close();
});

test('reconexión con sessionToken: misma identidad y snapshot completo', async () => {
  const { c, joined } = await join('Tamara');
  c.json({ type: 'op', operation: note('op-k1', 'e-1') });
  await c.waitFor('op:accepted');
  c.close();
  await c.closed;

  const { c: back, joined: again } = await join('Otro nombre', joined.room, joined.sessionToken);
  assert.equal(again.resumed, true);
  assert.equal(again.userId, joined.userId);
  assert.equal(again.sessionToken, joined.sessionToken);
  assert.equal(again.users[0].name, 'Tamara'); // conserva nombre y color de la sesión
  assert.equal(again.state.version, 1);
  assert.equal(again.state.elements['e-1'].createdBy, joined.userId);
  back.close();
});

test('SESSION_REPLACED: la conexión anterior recibe el error y se cierra con 4001', async () => {
  const { c: first, joined } = await join('Tamara');
  const { c: second, joined: again } = await join('Tamara', joined.room, joined.sessionToken);
  assert.equal(again.userId, joined.userId);
  const err = await first.waitFor('error');
  assert.equal(err.error.code, 'SESSION_REPLACED');
  assert.equal((await first.closed).code, 4001);

  // La sesión sigue conectada a través de la nueva conexión
  second.json({ type: 'op', operation: note('op-s1', 'e-1') });
  assert.equal((await second.waitFor('op:accepted')).operation.author.userId, joined.userId);
  second.close();
});

test('INVALID_SESSION deja la conexión abierta y permite entrar sin token', async () => {
  const { c: owner, joined } = await join('Tamara');
  const c = await connect();
  c.json({ type: 'join', user: 'Jean', create: false, room: joined.room, sessionToken: 'token-falso' });
  const err = await c.waitFor('error');
  assert.equal(err.error.code, 'INVALID_SESSION');
  assert.equal(err.error.field, 'sessionToken');
  c.json({ type: 'join', user: 'Jean', create: false, room: joined.room });
  const ok = await c.waitFor('joined');
  assert.equal(ok.resumed, false);
  c.close(); owner.close();
});

test('el token de una sala no sirve en otra', async () => {
  const { c: a, joined: ja } = await join('A');
  const { c: b, joined: jb } = await join('B');
  const c = await connect();
  c.json({ type: 'join', user: 'A', create: false, room: jb.room, sessionToken: ja.sessionToken });
  assert.equal((await c.waitFor('error')).error.code, 'INVALID_SESSION');
  a.close(); b.close(); c.close();
});

test('ROOM_NOT_FOUND para un código inexistente', async () => {
  const c = await connect();
  c.json({ type: 'join', user: 'Jean', create: false, room: 'ZZZZZZ' });
  const err = await c.waitFor('error');
  assert.equal(err.error.code, 'ROOM_NOT_FOUND');
  c.close();
});

test('ROOM_FULL cuenta las sesiones desconectadas que aún pueden reanudarse', async () => {
  const { c: a, joined } = await join('A');
  const { c: b } = await join('B', joined.room);
  const { c: d, joined: jd } = await join('D', joined.room);
  d.close();
  await d.closed;
  await sleep(30);

  // 2 conectados + 1 reanudable = 3 identidades (límite de prueba: 3)
  const e = await connect();
  e.json({ type: 'join', user: 'E', create: false, room: joined.room });
  assert.equal((await e.waitFor('error')).error.code, 'ROOM_FULL');

  // Reanudar nunca recibe ROOM_FULL
  const { c: dBack, joined: back } = await join('D', joined.room, jd.sessionToken);
  assert.equal(back.resumed, true);
  a.close(); b.close(); e.close(); dBack.close();
});

test('la sesión expira tras la retención y su lugar se libera', async () => {
  const { c: a, joined } = await join('A');
  const { c: b, joined: jb } = await join('B', joined.room);
  b.close();
  await b.closed;
  await sleep(RETENTION_MS + 100);
  const c = await connect();
  c.json({ type: 'join', user: 'B', create: false, room: joined.room, sessionToken: jb.sessionToken });
  assert.equal((await c.waitFor('error')).error.code, 'INVALID_SESSION');
  a.close(); c.close();
});

test('cursores: throttle por usuario, sin eco al emisor y sin perder la última posición', async () => {
  const { c: a, joined } = await join('A');
  const { c: b, joined: jb } = await join('B', joined.room);
  await sleep(50);
  a.drain(); b.drain();

  for (let i = 0; i <= 30; i += 1) b.json({ type: 'cursor', x: i * 10, y: i * 5 });
  a.json({ type: 'cursor', x: 7, y: 7 }); // el cursor de A no se pierde por el de B
  await sleep(200);

  const fromB = a.inbox.filter((m) => m.type === 'cursor' && m.userId === jb.userId);
  assert.ok(fromB.length >= 2 && fromB.length < 10, `llegaron ${fromB.length} cursores`);
  assert.deepEqual(fromB.at(-1), { type: 'cursor', userId: jb.userId, x: 300, y: 150 });
  assert.ok(b.inbox.some((m) => m.type === 'cursor' && m.userId === joined.userId && m.x === 7));
  assert.ok(!b.inbox.some((m) => m.type === 'cursor' && m.userId === jb.userId), 'sin eco al emisor');
  a.close(); b.close();
});

test('al salir un usuario, el resto recibe la presencia actualizada', async () => {
  const { c: a, joined } = await join('A');
  const { c: b } = await join('B', joined.room);
  await a.waitFor((m) => m.type === 'presence' && m.users.length === 2);
  b.close();
  const p = await a.waitFor((m) => m.type === 'presence' && m.users.length === 1);
  assert.equal(p.users[0].name, 'A');
  a.close();
});

test('/metrics expone salas, conexiones y operaciones', async () => {
  const res = await fetch(`${baseUrl}/metrics`);
  const m = await res.json();
  assert.equal(typeof m.rooms.rooms, 'number');
  assert.ok(m.operations.accepted >= 1);
  assert.ok(m.operations.rejectedByCode.DUPLICATE_OP >= 1);
  assert.equal(typeof m.websocket.connected, 'number');
});

test('salas vacías se eliminan y las suscripciones vuelven a 0', async () => {
  const { c, joined } = await join('Último');
  c.close();
  await c.closed;
  await sleep(EMPTY_ROOM_MS + 200);
  // Todas las salas de las pruebas anteriores también quedaron vacías
  assert.equal(app.rooms.getStats().rooms, 0);
  assert.equal(app.tracker.active, 0);

  const d = await connect();
  d.json({ type: 'join', user: 'X', create: false, room: joined.room });
  assert.equal((await d.waitFor('error')).error.code, 'ROOM_NOT_FOUND');
  d.close();
});

test('SERVER_FULL solo impide crear salas nuevas', async () => {
  // Servidor aparte con un límite de 2 salas
  const small = createApp({
    wsOptions: { logger: { error: () => {} } },
    roomOptions: { limits: { maxRooms: 2, maxUsersPerRoom: 10, sessionRetentionMs: 1000, emptyRoomMs: 1000 } },
  });
  await new Promise((r) => small.server.listen(0, r));
  const url = `ws://127.0.0.1:${small.server.address().port}/ws`;
  const open = () => new Promise((res, rej) => {
    const c = new WebSocket(url);
    const inbox = [];
    c.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    c.next = async (type) => {
      for (let i = 0; i < 50; i += 1) {
        const k = inbox.findIndex((m) => m.type === type);
        if (k >= 0) return inbox.splice(k, 1)[0];
        await sleep(20);
      }
      throw new Error(`sin ${type}`);
    };
    c.on('open', () => res(c));
    c.on('error', rej);
  });

  const a = await open();
  a.send(JSON.stringify({ type: 'join', user: 'A', create: true }));
  const ja = await a.next('joined');
  const b = await open();
  b.send(JSON.stringify({ type: 'join', user: 'B', create: true }));
  await b.next('joined');

  const c = await open();
  c.send(JSON.stringify({ type: 'join', user: 'C', create: true }));
  assert.equal((await c.next('error')).error.code, 'SERVER_FULL');

  // Entrar a una sala existente sí funciona
  c.send(JSON.stringify({ type: 'join', user: 'C', create: false, room: ja.room }));
  assert.equal((await c.next('joined')).users.length, 2);

  for (const x of [a, b, c]) x.terminate();
  await small.close();
  assert.equal(small.tracker.active, 0, 'al apagar, 0 suscripciones activas');
});
