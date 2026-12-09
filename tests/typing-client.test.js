// tests/typing-client.test.js
// Lógica del cliente para la escritura en tiempo real: estado de los demás y emisor local.
// Reloj y temporizadores falsos: las pruebas no esperan tiempo real.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTypingMessage, pruneTypers, keepTypers, typingByNote, createTypingEmitter,
  TYPING_TTL_MS, TYPING_SEND_INTERVAL_MS, TYPING_IDLE_MS,
} from '../client/js/typing.js';

// Reloj y temporizadores controlados a mano
const fakeClock = () => {
  let t = 0;
  let id = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { id += 1; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: (h) => { timers.delete(h); },
    advance(ms) {
      const target = t + ms;
      for (;;) {
        let next = null;
        for (const [h, v] of timers) if (v.at <= target && (next === null || v.at < next.v.at)) next = { h, v };
        if (next === null) break;
        t = next.v.at;
        timers.delete(next.h);
        next.v.fn();
      }
      t = target;
    },
  };
};

const emitterWithSent = () => {
  const clock = fakeClock();
  const sent = [];
  const emitter = createTypingEmitter({
    send: (m) => sent.push(m),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, sent, emitter };
};

// ---------- estado de los demás ----------

test('applyTypingMessage añade o actualiza al participante y nunca muta el mapa anterior', () => {
  const before = new Map();
  const a = applyTypingMessage(before, { userId: 'u-1', name: 'Ana', color: '#E4572E', noteId: 'n1', text: 'ho' }, 10);
  assert.equal(before.size, 0);
  assert.deepEqual(a.get('u-1'), { noteId: 'n1', text: 'ho', name: 'Ana', color: '#E4572E', at: 10 });
  const b = applyTypingMessage(a, { userId: 'u-1', name: 'Ana', color: '#E4572E', noteId: 'n1', text: 'hola' }, 20);
  assert.equal(b.get('u-1').text, 'hola');
  assert.equal(a.get('u-1').text, 'ho', 'el mapa anterior no cambia');
});

test('applyTypingMessage retira al participante con noteId null', () => {
  const a = applyTypingMessage(new Map(), { userId: 'u-1', name: 'Ana', color: '#fff', noteId: 'n1', text: 'x' }, 0);
  const b = applyTypingMessage(a, { userId: 'u-1', noteId: null }, 5);
  assert.equal(b.has('u-1'), false);
});

test('applyTypingMessage ignora mensajes sin userId', () => {
  const m = new Map();
  assert.equal(applyTypingMessage(m, { noteId: 'n1', text: 'x' }, 0), m);
});

test('pruneTypers retira a quien no actualizó dentro de TTL y avisa del cambio', () => {
  const m = applyTypingMessage(new Map(), { userId: 'u-1', name: 'Ana', color: '#fff', noteId: 'n1', text: 'x' }, 0);
  const early = pruneTypers(m, TYPING_TTL_MS - 1);
  assert.equal(early.changed, false);
  assert.equal(early.typers.has('u-1'), true);
  const late = pruneTypers(m, TYPING_TTL_MS);
  assert.equal(late.changed, true);
  assert.equal(late.typers.size, 0);
});

test('keepTypers conserva solo a quienes siguen en la sala', () => {
  let m = applyTypingMessage(new Map(), { userId: 'u-1', name: 'Ana', color: '#fff', noteId: 'n1', text: 'x' }, 0);
  m = applyTypingMessage(m, { userId: 'u-2', name: 'Beto', color: '#000', noteId: 'n1', text: 'y' }, 0);
  const kept = keepTypers(m, new Set(['u-2']));
  assert.deepEqual([...kept.keys()], ['u-2']);
});

test('typingByNote agrupa por nota y excluye al propio usuario', () => {
  let m = applyTypingMessage(new Map(), { userId: 'me', name: 'Yo', color: '#fff', noteId: 'n1', text: 'mío' }, 0);
  m = applyTypingMessage(m, { userId: 'u-1', name: 'Ana', color: '#E4572E', noteId: 'n1', text: 'a' }, 0);
  m = applyTypingMessage(m, { userId: 'u-2', name: 'Beto', color: '#2E86AB', noteId: 'n2', text: 'b' }, 0);
  const groups = typingByNote(m, 'me');
  assert.deepEqual(groups.get('n1'), [{ userId: 'u-1', name: 'Ana', color: '#E4572E', text: 'a' }]);
  assert.deepEqual(groups.get('n2'), [{ userId: 'u-2', name: 'Beto', color: '#2E86AB', text: 'b' }]);
  assert.equal(groups.size, 2);
});

// ---------- emisor local ----------

test('el primer cambio se envía al instante', () => {
  const { sent, emitter } = emitterWithSent();
  emitter.update('n1', 'h');
  assert.deepEqual(sent, [{ noteId: 'n1', text: 'h' }]);
  assert.equal(emitter.activeNoteId, 'n1');
  emitter.stop();
});

test('dentro de la ventana se agrupa y se envía solo el último texto', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'h');
  emitter.update('n1', 'ho');
  emitter.update('n1', 'hol');
  emitter.update('n1', 'hola');
  assert.equal(sent.length, 1, 'mientras dura la ventana no sale nada más');
  clock.advance(TYPING_SEND_INTERVAL_MS);
  assert.deepEqual(sent.at(-1), { noteId: 'n1', text: 'hola' });
  assert.equal(sent.length, 2);
  emitter.stop();
});

test('sin cambios de texto no reenvía', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  emitter.update('n1', 'a');
  clock.advance(TYPING_SEND_INTERVAL_MS * 2);
  assert.equal(sent.length, 1);
  emitter.stop();
});

test('cambiar de nota cierra la anterior con un fin de escritura antes de empezar la nueva', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  emitter.update('n2', 'x');
  assert.deepEqual(sent[1], { noteId: null });
  clock.advance(TYPING_SEND_INTERVAL_MS);
  assert.deepEqual(sent[2], { noteId: 'n2', text: 'x' });
  assert.equal(emitter.activeNoteId, 'n2');
  emitter.stop();
});

test('tras una pausa de TYPING_IDLE_MS se envía el fin de escritura', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  clock.advance(TYPING_IDLE_MS - 1);
  assert.equal(sent.at(-1).noteId, 'n1');
  clock.advance(1);
  assert.deepEqual(sent.at(-1), { noteId: null });
  assert.equal(emitter.activeNoteId, null);
});

test('escribir de nuevo antes de la pausa reinicia el tiempo de inactividad', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  clock.advance(TYPING_IDLE_MS - 500);
  emitter.update('n1', 'ab');
  clock.advance(TYPING_IDLE_MS - 500);
  assert.equal(sent.some((m) => m.noteId === null), false, 'aún no hay pausa completa');
  clock.advance(500);
  assert.deepEqual(sent.at(-1), { noteId: null });
  emitter.stop();
});

test('stop() envía el fin una sola vez y sin escritura abierta no envía nada', () => {
  const { sent, emitter } = emitterWithSent();
  emitter.stop();
  assert.deepEqual(sent, []);
  emitter.update('n1', 'a');
  emitter.stop();
  emitter.stop();
  assert.deepEqual(sent.filter((m) => m.noteId === null), [{ noteId: null }]);
});

test('stop() cancela el envío pendiente: un texto retenido no sale después del fin', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  emitter.update('n1', 'ab');   // retenido por la ventana
  emitter.stop();
  clock.advance(TYPING_SEND_INTERVAL_MS * 3);
  assert.deepEqual(sent, [{ noteId: 'n1', text: 'a' }, { noteId: null }]);
});

test('reset() limpia sin enviar nada (desconexión: el servidor ya retiró el indicador)', () => {
  const { clock, sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  emitter.update('n1', 'ab');
  emitter.reset();
  clock.advance(TYPING_IDLE_MS * 5);
  assert.deepEqual(sent, [{ noteId: 'n1', text: 'a' }]);
  assert.equal(emitter.activeNoteId, null);
});

test('update con noteId null equivale a stop()', () => {
  const { sent, emitter } = emitterWithSent();
  emitter.update('n1', 'a');
  emitter.update(null, '');
  assert.deepEqual(sent.at(-1), { noteId: null });
  assert.equal(emitter.activeNoteId, null);
});
