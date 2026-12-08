// tests/server-lifecycle.test.js
// Pruebas acordadas en el contrato v3.2 (decisiones J-1, J-4, J-5 y J-6):
// valores por defecto, conexión abierta tras errores de capacidad, apagado
// del servidor y heartbeat. No cambian el comportamiento del servidor.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';
import { ROOM_LIMITS } from '../server/rooms.js';
import { WS_DEFAULTS, CLOSE_CODES } from '../server/websocket.js';
import { LIMITS } from '../server/protocol.js';
import { CURSOR_WINDOW_MS } from '../server/events.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const silent = { error: () => {} };

// Levanta una aplicación completa en un puerto libre
const startApp = async ({ wsOptions = {}, limits } = {}) => {
  const app = createApp({
    wsOptions: { logger: silent, ...wsOptions },
    roomOptions: { logger: silent, ...(limits && { limits: { ...ROOM_LIMITS, ...limits } }) },
  });
  await new Promise((r) => app.server.listen(0, r));
  return { app, url: `ws://127.0.0.1:${app.server.address().port}/ws` };
};

// Cliente de prueba: guarda los mensajes y permite esperar uno por tipo o el cierre
const connect = (url, options) => new Promise((resolve, reject) => {
  const c = new WebSocket(url, options);
  const inbox = [];
  c.on('message', (d) => inbox.push(JSON.parse(d.toString())));
  c.next = async (type, ms = 2000) => {
    for (let waited = 0; waited < ms; waited += 10) {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await sleep(10);
    }
    throw new Error(`sin mensaje ${type} a tiempo`);
  };
  c.json = (obj) => c.send(JSON.stringify(obj));
  c.inbox = inbox;
  c.closed = new Promise((res) => c.on('close', (code, reason) => res({ code, reason: reason.toString() })));
  c.on('open', () => resolve(c));
  c.on('error', reject);
});

// ---------- J-1: valores por defecto ----------

test('J-1: los valores por defecto coinciden con el contrato v3.2', () => {
  assert.deepEqual({ ...ROOM_LIMITS }, {
    maxRooms: 50,
    maxUsersPerRoom: 10,
    sessionRetentionMs: 5 * 60_000,
    emptyRoomMs: 10 * 60_000,
  });
  assert.deepEqual({ ...WS_DEFAULTS }, {
    path: '/ws',
    maxPayload: 32 * 1024,
    joinTimeoutMs: 10_000,
    heartbeatMs: 30_000,
  });
  assert.equal(LIMITS.maxPayloadBytes, 32 * 1024);
  assert.equal(LIMITS.maxPendingOpIds, 200);
  assert.equal(CURSOR_WINDOW_MS, 50);
  assert.ok(ROOM_LIMITS.emptyRoomMs >= ROOM_LIMITS.sessionRetentionMs,
    'una sala vacía no debe borrarse antes de que expiren sus sesiones');
});

test('J-1: los valores por defecto están congelados', () => {
  assert.ok(Object.isFrozen(ROOM_LIMITS));
  assert.ok(Object.isFrozen(WS_DEFAULTS));
});

// ---------- J-4: la conexión sigue abierta tras ROOM_FULL y SERVER_FULL ----------

test('J-4: tras ROOM_FULL la conexión sigue abierta y admite otro join', async () => {
  const { app, url } = await startApp({ limits: { maxUsersPerRoom: 1 } });
  const owner = await connect(url);
  owner.json({ type: 'join', user: 'Dueño', create: true });
  const { room } = await owner.next('joined');

  const c = await connect(url);
  c.json({ type: 'join', user: 'Invitado', create: false, room });
  assert.equal((await c.next('error')).error.code, 'ROOM_FULL');
  await sleep(50);
  assert.equal(c.readyState, WebSocket.OPEN, 'la conexión debe seguir abierta');

  // El mismo socket puede crear su propia sala dentro de la ventana de join
  c.json({ type: 'join', user: 'Invitado', create: true });
  const joined = await c.next('joined');
  assert.notEqual(joined.room, room);

  owner.terminate(); c.terminate();
  await app.close();
});

test('J-4: tras SERVER_FULL la conexión sigue abierta y admite otro join', async () => {
  const { app, url } = await startApp({ limits: { maxRooms: 1 } });
  const owner = await connect(url);
  owner.json({ type: 'join', user: 'Dueño', create: true });
  const { room } = await owner.next('joined');

  const c = await connect(url);
  c.json({ type: 'join', user: 'Otro', create: true });
  assert.equal((await c.next('error')).error.code, 'SERVER_FULL');
  await sleep(50);
  assert.equal(c.readyState, WebSocket.OPEN, 'la conexión debe seguir abierta');

  c.json({ type: 'join', user: 'Otro', create: false, room });
  assert.equal((await c.next('joined')).room, room);

  owner.terminate(); c.terminate();
  await app.close();
});

// ---------- J-5: apagado del servidor ----------

test('J-5: al apagar, todas las conexiones se cierran con 1001 SERVER_SHUTDOWN', async () => {
  const { app, url } = await startApp();
  const joinedClient = await connect(url);
  joinedClient.json({ type: 'join', user: 'Dentro', create: true });
  await joinedClient.next('joined');
  const waitingClient = await connect(url); // conectado pero sin join

  await app.close();

  for (const c of [joinedClient, waitingClient]) {
    const { code, reason } = await c.closed;
    assert.equal(code, CLOSE_CODES.SERVER_SHUTDOWN);
    assert.equal(code, 1001);
    assert.equal(reason, 'SERVER_SHUTDOWN');
  }
  // Sin mensaje error antes del cierre (contrato J-5)
  await assert.rejects(joinedClient.next('error', 50));
  assert.equal(app.tracker.active, 0, 'sin suscripciones activas tras el apagado');
  assert.equal(app.rooms.getStats().rooms, 0);
});

// ---------- J-6: heartbeat ----------

test('J-6: el heartbeat termina una conexión que no responde y mantiene las que sí', async () => {
  const { app, url } = await startApp({ wsOptions: { heartbeatMs: 80, joinTimeoutMs: 5000 } });

  // Cliente que no responde a los ping (simula una red caída sin cierre)
  const dead = await connect(url, { autoPong: false });
  dead.json({ type: 'join', user: 'Caído', create: true });
  const { room } = await dead.next('joined');

  // Cliente normal: ws responde a los ping automáticamente
  const alive = await connect(url);
  alive.json({ type: 'join', user: 'Activo', create: false, room });
  await alive.next('joined');

  const { code } = await dead.closed; // terminado por el servidor
  assert.equal(code, 1006, 'terminate() no envía marco de cierre: el cliente ve 1006');

  // El que responde sigue conectado varios ciclos después
  await sleep(300);
  assert.equal(alive.readyState, WebSocket.OPEN);

  // La última presencia que recibió la sala ya no incluye al usuario caído
  const lastPresence = alive.inbox.filter((m) => m.type === 'presence').at(-1);
  assert.deepEqual(lastPresence.users.map((u) => u.name), ['Activo']);
  const stats = app.rooms.getStats();
  assert.equal(stats.connectedUsers, 1);
  assert.equal(stats.sessions, 2, 'la sesión del caído se conserva para poder reanudarla');

  alive.terminate();
  await app.close();
});
