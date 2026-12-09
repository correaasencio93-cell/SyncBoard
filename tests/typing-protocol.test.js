// tests/typing-protocol.test.js
// Validación pura del mensaje cliente `typing` (forma del mensaje; sin red ni reloj).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLIENT_MESSAGE_TYPES, TYPING_TEXT_MAX, validateTyping, decodeClientMessage } from '../server/protocol.js';

const raw = (obj) => JSON.stringify({ type: 'typing', ...obj });

test('typing es un tipo de mensaje cliente reconocido (los demás tipos no cambian)', () => {
  assert.deepEqual(CLIENT_MESSAGE_TYPES, ['join', 'op', 'resync', 'cursor', 'typing']);
  assert.equal(TYPING_TEXT_MAX, 500);
});

test('escritura válida: noteId y texto', () => {
  const r = decodeClientMessage(raw({ noteId: 'e-1', text: 'hola' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.message, { type: 'typing', noteId: 'e-1', text: 'hola' });
});

test('texto vacío es válido (se acaba de empezar a escribir)', () => {
  assert.equal(decodeClientMessage(raw({ noteId: 'e-1', text: '' })).ok, true);
});

test('fin de escritura: noteId null, sin texto', () => {
  const r = decodeClientMessage(raw({ noteId: null }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.message, { type: 'typing', noteId: null });
});

test('el límite de texto cuenta caracteres, como core/ (500 emojis = 500 caracteres)', () => {
  assert.equal(validateTyping({ noteId: 'e-1', text: '😀'.repeat(500) }).ok, true);
  assert.equal(validateTyping({ noteId: 'e-1', text: 'a'.repeat(500) }).ok, true);
  const tooLong = validateTyping({ noteId: 'e-1', text: 'a'.repeat(501) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.drop, true);
});

test('noteId inválido se descarta sin respuesta (ausente, no texto, vacío o demasiado largo)', () => {
  for (const noteId of [undefined, 42, '', 'x'.repeat(65), { id: 'e-1' }, ['e-1']]) {
    const r = validateTyping({ noteId, text: 'hola' });
    assert.equal(r.ok, false, `noteId ${JSON.stringify(noteId)} debería rechazarse`);
    assert.equal(r.drop, true);
  }
});

test('texto ausente o no textual se descarta cuando hay noteId', () => {
  for (const text of [undefined, 7, null, ['a'], { t: 'a' }]) {
    const r = validateTyping({ noteId: 'e-1', text });
    assert.equal(r.ok, false, `texto ${JSON.stringify(text)} debería rechazarse`);
    assert.equal(r.drop, true);
  }
});

test('un JSON con type typing y forma incorrecta no genera error de protocolo', () => {
  // Un mensaje descartado no se responde: el resultado es drop, no un error al cliente
  const r = decodeClientMessage(raw({ noteId: 'e-1', text: 'a'.repeat(600) }));
  assert.equal(r.ok, false);
  assert.equal(r.drop, true);
  assert.equal(r.error, undefined);
});
