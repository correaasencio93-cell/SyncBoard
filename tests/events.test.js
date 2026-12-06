// tests/events.test.js
// Pruebas del reductor puro y del pipeline RxJS de una sala (server/events.js)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../server/domain.js';
import {
  reduceRoom, createInitialAcc, createRoomPipeline, createCursorStream,
  createMetrics, createSubscriptionTracker,
} from '../server/events.js';

const reducer = reduceRoom(domain);
const meta = { author: { userId: 'u-1', name: 'Jean' }, timestamp: 1000 };
const createNote = (opId, id) => ({
  opId, type: 'create', elementId: id, baseVersion: 0,
  payload: { element: { type: 'note', x: 10, y: 10, width: 100, height: 80, color: '#FFE08A' } },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('reduceRoom: operación aceptada → nuevo estado y outcome con version, author y timestamp', () => {
  const acc0 = createInitialAcc(domain);
  const acc1 = reducer(acc0, { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-1'), meta });
  assert.equal(acc1.state.version, 1);
  assert.equal(acc1.outcome.ok, true);
  assert.deepEqual(acc1.outcome.operation, { ...createNote('op-1', 'e-1'), version: 1, ...meta });
  assert.equal(acc0.state.version, 0, 'el acumulado anterior no se modifica');
});

test('reduceRoom: operación rechazada → mismo estado y registro', () => {
  const acc0 = createInitialAcc(domain);
  const op = { opId: 'op-x', type: 'move', elementId: 'no-existe', payload: { x: 1, y: 1 }, baseVersion: 0 };
  const acc1 = reducer(acc0, { kind: 'op', socketId: 's1', operation: op, meta });
  assert.equal(acc1.state, acc0.state);
  assert.equal(acc1.registry, acc0.registry);
  assert.deepEqual(acc1.outcome, { kind: 'op', socketId: 's1', ok: false, opId: 'op-x',
    error: { code: 'ELEMENT_NOT_FOUND', message: 'El elemento no existe', field: 'elementId' } });
});

test('reduceRoom: duplicado y opId reutilizado', () => {
  let acc = reducer(createInitialAcc(domain), { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-1'), meta });
  acc = reducer(acc, { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-1'), meta });
  assert.equal(acc.outcome.error.code, 'DUPLICATE_OP');
  acc = reducer(acc, { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-2'), meta });
  assert.equal(acc.outcome.error.code, 'OPID_REUSED');
  assert.equal(acc.state.version, 1);
});

test('reduceRoom: snapshot y resync salen del mismo acumulado', () => {
  const acc1 = reducer(createInitialAcc(domain), { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-1'), meta });
  const session = { userId: 'u-2', sessionToken: 't', resumed: false, users: [] };
  const joined = reducer(acc1, { kind: 'snapshot', socketId: 's2', session });
  assert.equal(joined.outcome.kind, 'joined');
  assert.equal(joined.outcome.state, acc1.state);
  assert.equal(joined.outcome.session, session);

  const st = reducer(acc1, { kind: 'resync', socketId: 's2', requestId: 'rs-1', pendingOpIds: ['op-1', 'op-9'] });
  assert.deepEqual(st.outcome, {
    kind: 'state', socketId: 's2', requestId: 'rs-1', state: acc1.state, registryFloor: 0,
    results: [{ opId: 'op-1', status: 'accepted', version: 1 }, { opId: 'op-9', status: 'not_accepted' }],
  });
  assert.equal(st.state, acc1.state);
});

test('reduceRoom: una excepción del core produce INTERNAL_ERROR y conserva el acumulado', () => {
  const broken = { ...domain, processOperation: () => { throw new Error('bug'); } };
  const acc0 = createInitialAcc(domain);
  const acc1 = reduceRoom(broken)(acc0, { kind: 'op', socketId: 's1', operation: createNote('op-1', 'e-1'), meta });
  assert.equal(acc1.state, acc0.state);
  assert.equal(acc1.outcome.kind, 'error');
  assert.equal(acc1.outcome.error.code, 'INTERNAL_ERROR');
});

// Pipeline completo con entregas falsas
const createTestPipeline = (overrides = {}) => {
  const sent = [];
  const metrics = createMetrics(() => 5000);
  const tracker = createSubscriptionTracker();
  const pipeline = createRoomPipeline({
    roomCode: 'ABC123', domain, metrics, tracker, now: () => 5000,
    logger: { error: () => {} },
    deliver: {
      toSocket: (socketId, msg) => sent.push({ to: socketId, msg }),
      toRoom: (msg) => sent.push({ to: 'room', msg }),
    },
    ...overrides,
  });
  return { sent, metrics, tracker, pipeline };
};

test('pipeline: map añade author y timestamp del servidor; consumidor A difunde op:accepted', () => {
  const { sent, pipeline } = createTestPipeline();
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'Jean', operation: createNote('op-1', 'e-1') });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'room');
  assert.equal(sent[0].msg.type, 'op:accepted');
  assert.deepEqual(sent[0].msg.operation.author, { userId: 'u-1', name: 'Jean' });
  assert.equal(sent[0].msg.operation.timestamp, 5000);
  assert.equal(sent[0].msg.operation.version, 1);
});

test('pipeline: rechazos, joined y state van solo al socket correspondiente', () => {
  const { sent, pipeline } = createTestPipeline();
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: { opId: 'o', type: 'delete', elementId: 'nada', payload: {}, baseVersion: 0 } });
  pipeline.dispatch({ kind: 'snapshot', socketId: 's2', session: { userId: 'u-2', sessionToken: 'tok', resumed: false, users: [] } });
  pipeline.dispatch({ kind: 'resync', socketId: 's3', requestId: 'rs', pendingOpIds: [] });
  assert.deepEqual(sent.map((s) => [s.to, s.msg.type]), [['s1', 'op:rejected'], ['s2', 'joined'], ['s3', 'state']]);
  assert.deepEqual(Object.keys(sent[1].msg).sort(), ['resumed', 'room', 'sessionToken', 'state', 'type', 'userId', 'users']);
  assert.equal(sent[1].msg.room, 'ABC123');
  assert.deepEqual(sent[2].msg.results, []);
});

test('pipeline: un solo scan para los dos consumidores (multicast con share)', () => {
  const { sent, metrics, pipeline } = createTestPipeline();
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: createNote('op-1', 'e-1') });
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: createNote('op-2', 'e-2') });
  // Si cada consumidor tuviera su propio scan, las versiones seguirían igual,
  // pero el core se ejecutaría dos veces: lo comprobamos contando llamadas.
  assert.deepEqual(sent.map((s) => s.msg.operation.version), [1, 2]);
  const m = metrics.snapshot();
  assert.equal(m.accepted, 2);
  assert.deepEqual(m.acceptedByType, { create: 2 });
  assert.equal(m.opsLastMinute, 2);
});

test('pipeline: el core se ejecuta una sola vez por operación', () => {
  let calls = 0;
  const counting = { ...domain, processOperation: (...a) => { calls += 1; return domain.processOperation(...a); } };
  const { pipeline } = createTestPipeline({ domain: counting });
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: createNote('op-1', 'e-1') });
  assert.equal(calls, 1);
});

test('pipeline: un fallo en el consumidor A no detiene al B ni a la sala', () => {
  let fail = true;
  const { metrics, pipeline } = createTestPipeline({
    deliver: {
      toSocket: () => {},
      toRoom: () => { if (fail) { fail = false; throw new Error('socket roto'); } },
    },
  });
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: createNote('op-1', 'e-1') });
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: createNote('op-2', 'e-2') });
  assert.equal(metrics.snapshot().accepted, 2);
});

test('pipeline: métricas de rechazos por código y de resync', () => {
  const { metrics, pipeline } = createTestPipeline();
  pipeline.dispatch({ kind: 'op', socketId: 's1', userId: 'u-1', name: 'J', operation: { opId: 'o', type: 'move', elementId: 'x', payload: { x: 1, y: 1 }, baseVersion: 0 } });
  pipeline.dispatch({ kind: 'resync', socketId: 's1', requestId: 'r', pendingOpIds: [] });
  const m = metrics.snapshot();
  assert.deepEqual(m.rejectedByCode, { ELEMENT_NOT_FOUND: 1 });
  assert.equal(m.resyncs, 1);
});

test('pipeline: destroy deja 0 suscripciones activas', () => {
  const { tracker, pipeline } = createTestPipeline();
  assert.equal(tracker.active, 2);
  pipeline.destroy();
  assert.equal(tracker.active, 0);
});

test('cursores: throttleTime de 50 ms conserva la primera y la última posición', async () => {
  const emitted = [];
  const metrics = createMetrics();
  const tracker = createSubscriptionTracker();
  const cursor = createCursorStream({ metrics, tracker, onEmit: (x, y) => emitted.push([x, y]) });
  for (let i = 0; i < 20; i += 1) cursor.push(i, i);
  assert.deepEqual(emitted, [[0, 0]]);
  await sleep(80);
  assert.deepEqual(emitted, [[0, 0], [19, 19]]);
  const m = metrics.snapshot();
  assert.equal(m.cursorsIn, 20);
  assert.equal(m.cursorsOut, 2);
  cursor.dispose();
  assert.equal(tracker.active, 0);
});
