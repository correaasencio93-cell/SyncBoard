// tests/typing-sync.test.js
// Integración: servidor completo con clientes WebSocket reales. Comprueba la escritura en
// tiempo real entre dos (y tres) participantes: quién la recibe, que no toca el estado y que
// el guardado definitivo sigue siendo la operación update.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cliente de prueba: guarda los mensajes y permite esperar uno que cumpla una condición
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
  c.typingFrom = (noteId) => c.inbox.filter((m) => m.type === 'typing' && (noteId === undefined || m.noteId === noteId));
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

// Crea una sala con A y entra B (y C si se pide). Devuelve clientes y la sala.
const roomWith = async (names = ['Ana', 'Beto']) => {
  const first = await join(names[0]);
  const room = first.joined.room;
  const others = [];
  for (const name of names.slice(1)) {
    const o = await join(name, room);
    others.push(o);
  }
  await sleep(50);
  return { room, a: first, others };
};

const createNote = (c, opId, elementId, baseVersion) => {
  c.json({
    type: 'op',
    operation: {
      opId, type: 'create', elementId, baseVersion,
      payload: { element: { type: 'note', x: 10, y: 10, width: 100, height: 80, color: '#FFE08A' } },
    },
  });
};

test('la escritura de Ana llega a Beto con nombre, color, nota y texto; Ana no recibe su propio eco', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  const { c: ca, joined: ja } = a;
  createNote(ca, 'op-1', 'n-1', 0);
  await b.c.waitFor((m) => m.type === 'op:accepted');
  await ca.waitFor((m) => m.type === 'op:accepted');

  ca.json({ type: 'typing', noteId: 'n-1', text: 'hol' });
  const msg = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === 'n-1');
  assert.equal(msg.userId, ja.userId);
  assert.equal(msg.name, 'Ana');
  assert.equal(typeof msg.color, 'string');
  assert.equal(msg.text, 'hol');

  await sleep(150);
  assert.equal(ca.typingFrom().length, 0, 'el emisor no recibe su propia escritura');
});

test('la escritura temporal no genera operaciones ni cambia el estado: Beto sigue viendo el texto confirmado', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  createNote(a.c, 'op-2', 'n-2', 0);
  await a.c.waitFor((m) => m.type === 'op:accepted');
  await b.c.waitFor((m) => m.type === 'op:accepted');

  // Mientras Ana escribe, no deben aparecer ni op:accepted ni op:rejected
  a.c.json({ type: 'typing', noteId: 'n-2', text: 'borrador sin guardar' });
  await b.c.waitFor((m) => m.type === 'typing' && m.text === 'borrador sin guardar');
  await sleep(150);
  assert.equal(b.c.inbox.filter((m) => m.type === 'op:accepted' || m.type === 'op:rejected').length, 0);
  assert.equal(a.c.inbox.filter((m) => m.type === 'op:accepted' || m.type === 'op:rejected').length, 0);

  // Beto pide el estado: el texto confirmado sigue vacío, no el borrador de Ana
  b.c.json({ type: 'resync', requestId: 'r-1', pendingOpIds: [] });
  const state = await b.c.waitFor((m) => m.type === 'state' && m.requestId === 'r-1');
  assert.equal(state.state.elements['n-2'].text ?? '', '');
});

test('el guardado definitivo sigue siendo la operación update con «Guardar»', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  createNote(a.c, 'op-3', 'n-3', 0);
  await a.c.waitFor((m) => m.type === 'op:accepted');
  await b.c.waitFor((m) => m.type === 'op:accepted');

  a.c.json({ type: 'typing', noteId: 'n-3', text: 'casi listo' });
  await b.c.waitFor((m) => m.type === 'typing' && m.text === 'casi listo');
  a.c.json({ type: 'typing', noteId: null });
  const end = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === null);
  assert.equal(end.userId, a.joined.userId);

  a.c.json({ type: 'op', operation: { opId: 'op-3b', type: 'update', elementId: 'n-3', baseVersion: 1, payload: { changes: { text: 'final' } } } });
  const accepted = await b.c.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === 'op-3b');
  assert.equal(accepted.operation.type, 'update');
  assert.deepEqual(accepted.operation.payload, { changes: { text: 'final' } });
  assert.equal(accepted.operation.version, 2);
});

test('el fin de escritura (noteId null) llega a los demás', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  a.c.json({ type: 'typing', noteId: 'n-4', text: 'x' });
  await b.c.waitFor((m) => m.type === 'typing' && m.noteId === 'n-4');
  a.c.json({ type: 'typing', noteId: null });
  const end = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === null);
  assert.equal(end.userId, a.joined.userId);
});

test('al cerrar la conexión el indicador se retira y la suscripción se libera', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  const baseline = app.tracker.active;
  a.c.json({ type: 'typing', noteId: 'n-5', text: 'adiós' });
  await b.c.waitFor((m) => m.type === 'typing' && m.noteId === 'n-5');
  a.c.close(1000, 'bye');
  const end = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === null);
  assert.equal(end.userId, a.joined.userId);
  await sleep(50);
  // Se liberan dos flujos de Ana: el de cursor y el de escritura
  assert.equal(app.tracker.active, baseline - 2, 'se liberan las suscripciones de cursor y escritura de Ana');
});

test('al reanudar la sesión desde otra conexión, la escritura anterior termina', async () => {
  const { room, a, others: [b] } = await roomWith(['Ana', 'Beto']);
  a.c.json({ type: 'typing', noteId: 'n-6', text: 'antes' });
  await b.c.waitFor((m) => m.type === 'typing' && m.noteId === 'n-6');
  const a2 = await join('Ana', room, a.joined.sessionToken);
  const end = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === null);
  assert.equal(end.userId, a.joined.userId);

  a2.c.json({ type: 'typing', noteId: 'n-6', text: 'después' });
  const msg = await b.c.waitFor((m) => m.type === 'typing' && m.text === 'después');
  assert.equal(msg.userId, a.joined.userId, 'la sesión reanudada conserva su identidad');
});

test('un mensaje de escritura inválido se descarta sin error y sin difusión', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  a.c.json({ type: 'typing', noteId: 'n-7', text: 'a'.repeat(501) });
  a.c.json({ type: 'typing', noteId: 42, text: 'x' });
  await sleep(200);
  assert.equal(a.c.inbox.filter((m) => m.type === 'error').length, 0, 'no hay respuesta de error');
  assert.equal(b.c.typingFrom().length, 0, 'nada llega a los demás');
});

test('una ráfaga se agrupa: pocos mensajes, y el último texto siempre llega', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  for (let i = 0; i < 30; i += 1) a.c.json({ type: 'typing', noteId: 'n-8', text: `texto-${i}` });
  await sleep(400);
  const received = b.c.typingFrom('n-8');
  assert.ok(received.length >= 1 && received.length <= 5, `recibidos ${received.length}`);
  assert.equal(received.at(-1).text, 'texto-29');
});

test('el texto de 500 caracteres se difunde completo (dentro del límite de 32 KB)', async () => {
  const { a, others: [b] } = await roomWith(['Ana', 'Beto']);
  const text = 'ñ'.repeat(500);
  a.c.json({ type: 'typing', noteId: 'n-9', text });
  const msg = await b.c.waitFor((m) => m.type === 'typing' && m.noteId === 'n-9');
  assert.equal(msg.text, text);
  assert.equal(a.c.readyState, WebSocket.OPEN, 'la conexión sigue abierta');
});

test('con tres participantes, dos escriben en la misma nota y el tercero ve a ambos', async () => {
  const { a, others: [b, c] } = await roomWith(['Ana', 'Beto', 'Carla']);
  a.c.json({ type: 'typing', noteId: 'n-10', text: 'uno' });
  b.c.json({ type: 'typing', noteId: 'n-10', text: 'dos' });
  await sleep(300);
  const names = new Set(c.c.typingFrom('n-10').map((m) => m.name));
  assert.ok(names.has('Ana') && names.has('Beto'), `vistos: ${[...names].join(', ')}`);
});
