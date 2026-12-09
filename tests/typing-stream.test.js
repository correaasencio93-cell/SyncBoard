// tests/typing-stream.test.js
// Flujo de escritura del servidor (RxJS real, tiempos cortos): agrupación, fin de escritura,
// caducidad y liberación de suscripciones.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTypingStream, createSubscriptionTracker } from '../server/events.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WINDOW = 50;
const TTL = 150;

const setup = (opts = {}) => {
  const out = [];
  const tracker = createSubscriptionTracker();
  const stream = createTypingStream({
    tracker,
    windowMs: WINDOW,
    ttlMs: TTL,
    onEmit: (noteId, text) => out.push([noteId, text]),
    ...opts,
  });
  return { out, tracker, stream };
};

test('el primer texto sale al instante y la suscripción cuenta como activa', () => {
  const { out, tracker, stream } = setup();
  assert.equal(tracker.active, 1);
  stream.push('n1', 'a');
  assert.deepEqual(out, [['n1', 'a']]);
  stream.stop();
  assert.equal(tracker.active, 0);
});

test('una ráfaga se agrupa y el último texto siempre llega', async () => {
  const { out, stream } = setup();
  stream.push('n1', 'a');
  stream.push('n1', 'ab');
  stream.push('n1', 'abc');
  await sleep(WINDOW * 3);
  assert.deepEqual(out, [['n1', 'a'], ['n1', 'abc']]);
  stream.stop();
});

test('el fin de escritura llega después de un texto pendiente y no deja el texto viejo', async () => {
  const { out, stream } = setup();
  stream.push('n1', 'a');
  stream.push('n1', 'ab');   // pendiente por la ventana
  stream.push(null, null);   // fin de escritura
  await sleep(WINDOW * 3);
  assert.deepEqual(out, [['n1', 'a'], [null, null]]);
  stream.stop();
});

test('stop() es síncrono: quita el indicador y cancela el texto pendiente', async () => {
  const { out, tracker, stream } = setup();
  stream.push('n1', 'a');
  stream.push('n1', 'ab');   // pendiente
  stream.stop();
  assert.deepEqual(out, [['n1', 'a'], [null, null]]);
  await sleep(WINDOW * 3);
  assert.deepEqual(out, [['n1', 'a'], [null, null]], 'no debe aparecer "ab" tras el fin');
  assert.equal(tracker.active, 0);
});

test('stop() sin escritura activa no emite nada y es idempotente', () => {
  const { out, stream } = setup();
  stream.stop();
  stream.stop();
  assert.deepEqual(out, []);
});

test('stop() dos veces con escritura activa emite un solo fin', () => {
  const { out, stream } = setup();
  stream.push('n1', 'a');
  stream.stop();
  stream.stop();
  assert.deepEqual(out, [['n1', 'a'], [null, null]]);
});

test('sin actualizaciones durante ttlMs, se retira el indicador', async () => {
  const { out, stream } = setup();
  stream.push('n1', 'a');
  await sleep(TTL + WINDOW * 2);
  assert.deepEqual(out, [['n1', 'a'], [null, null]]);
  stream.stop();
  assert.equal(out.length, 2, 'stop() no repite un fin ya emitido');
});

test('mientras se sigue escribiendo, el indicador no caduca', async () => {
  const { out, stream } = setup();
  for (let i = 0; i < 8; i += 1) {
    stream.push('n1', `t${i}`);
    await sleep(TTL / 3);
  }
  assert.equal(out.some(([noteId]) => noteId === null), false, 'no debe haber fin durante la escritura');
  stream.stop();
});

test('stop() libera la suscripción aunque haya temporizadores pendientes', async () => {
  const { out, tracker, stream } = setup();
  stream.push('n1', 'a');
  stream.stop();
  await sleep(TTL * 2);
  assert.equal(tracker.active, 0);
  assert.equal(out.filter(([noteId]) => noteId === null).length, 1);
});
