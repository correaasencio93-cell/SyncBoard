// tests/protocol.test.js
// Pruebas de las funciones puras de validación de mensajes (server/protocol.js)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeClientMessage, pickEnvelope } from '../server/protocol.js';

const decode = (obj) => decodeClientMessage(JSON.stringify(obj));
const codeOf = (result) => result.error?.code;

test('texto que no es JSON → MALFORMED_MESSAGE', () => {
  assert.equal(codeOf(decodeClientMessage('{no es json')), 'MALFORMED_MESSAGE');
});

test('JSON que no es objeto → MALFORMED_MESSAGE', () => {
  assert.equal(codeOf(decodeClientMessage('[1,2]')), 'MALFORMED_MESSAGE');
  assert.equal(codeOf(decodeClientMessage('null')), 'MALFORMED_MESSAGE');
});

test('type desconocido o "snapshot" desde la red → UNKNOWN_MESSAGE', () => {
  assert.equal(codeOf(decode({ type: 'hola' })), 'UNKNOWN_MESSAGE');
  assert.equal(codeOf(decode({ type: 'snapshot' })), 'UNKNOWN_MESSAGE');
  assert.equal(codeOf(decode({})), 'UNKNOWN_MESSAGE');
});

test('join para crear sala: válido e ignora room y sessionToken', () => {
  const r = decode({ type: 'join', user: '  Tamara ', create: true, room: 'XXXXXX', sessionToken: 't' });
  assert.deepEqual(r, { ok: true, message: { type: 'join', user: 'Tamara', create: true } });
});

test('join a sala existente, con y sin token', () => {
  assert.deepEqual(decode({ type: 'join', user: 'Jean', create: false, room: 'K7Q2XM' }).message,
    { type: 'join', user: 'Jean', create: false, room: 'K7Q2XM' });
  assert.equal(decode({ type: 'join', user: 'Jean', create: false, room: 'K7Q2XM', sessionToken: 'abc' })
    .message.sessionToken, 'abc');
});

test('join con nombre inválido → INVALID_USERNAME', () => {
  assert.equal(codeOf(decode({ type: 'join', user: '', create: true })), 'INVALID_USERNAME');
  assert.equal(codeOf(decode({ type: 'join', user: '   ', create: true })), 'INVALID_USERNAME');
  assert.equal(codeOf(decode({ type: 'join', user: 'x'.repeat(21), create: true })), 'INVALID_USERNAME');
  assert.equal(codeOf(decode({ type: 'join', user: 42, create: true })), 'INVALID_USERNAME');
});

test('join sin create booleano → MALFORMED_MESSAGE', () => {
  const r = decode({ type: 'join', user: 'Jean', create: 'si' });
  assert.equal(codeOf(r), 'MALFORMED_MESSAGE');
  assert.equal(r.error.field, 'create');
});

test('join con código de sala inválido → INVALID_ROOM_CODE', () => {
  for (const room of [undefined, 'k7q2xm', 'K7Q2X', 'K7Q2XMM', 'K7-2XM']) {
    assert.equal(codeOf(decode({ type: 'join', user: 'Jean', create: false, room })), 'INVALID_ROOM_CODE');
  }
});

test('op: conserva solo los 5 campos del sobre', () => {
  const r = decode({
    type: 'op',
    operation: {
      opId: 'op-1', type: 'move', elementId: 'e-1', payload: { x: 1, y: 2 }, baseVersion: 0,
      author: { userId: 'falso' }, version: 999, timestamp: 1,
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.message.operation).sort(),
    ['baseVersion', 'elementId', 'opId', 'payload', 'type']);
});

test('op con opId o baseVersion inválidos → MALFORMED_MESSAGE con field', () => {
  const base = { opId: 'op-1', type: 'move', elementId: 'e-1', payload: {}, baseVersion: 0 };
  assert.equal(decode({ type: 'op' }).error.field, 'operation');
  assert.equal(decode({ type: 'op', operation: { ...base, opId: '' } }).error.field, 'operation.opId');
  assert.equal(decode({ type: 'op', operation: { ...base, opId: 'x'.repeat(65) } }).error.field, 'operation.opId');
  assert.equal(decode({ type: 'op', operation: { ...base, baseVersion: -1 } }).error.field, 'operation.baseVersion');
  assert.equal(decode({ type: 'op', operation: { ...base, baseVersion: 1.5 } }).error.field, 'operation.baseVersion');
});

test('resync válido y pendingOpIds por defecto vacío', () => {
  assert.deepEqual(decode({ type: 'resync', requestId: 'rs-1' }).message,
    { type: 'resync', requestId: 'rs-1', pendingOpIds: [] });
});

test('resync inválido → MALFORMED_MESSAGE', () => {
  assert.equal(decode({ type: 'resync' }).error.field, 'requestId');
  const tooMany = Array.from({ length: 201 }, (_, i) => `op-${i}`);
  assert.equal(decode({ type: 'resync', requestId: 'r', pendingOpIds: tooMany }).error.field, 'pendingOpIds');
  assert.equal(decode({ type: 'resync', requestId: 'r', pendingOpIds: [1] }).error.field, 'pendingOpIds');
});

test('un resync con 200 opId de 64 caracteres cabe en 32 KB', () => {
  const ids = Array.from({ length: 200 }, (_, i) => String(i).padStart(64, 'x'));
  const raw = JSON.stringify({ type: 'resync', requestId: 'r'.repeat(64), pendingOpIds: ids });
  assert.ok(Buffer.byteLength(raw) < 32 * 1024);
  assert.equal(decodeClientMessage(raw).ok, true);
});

test('cursor válido; fuera del lienzo se descarta sin error', () => {
  assert.deepEqual(decode({ type: 'cursor', x: 4000, y: 0 }).message, { type: 'cursor', x: 4000, y: 0 });
  for (const [x, y] of [[-1, 0], [0, 3001], ['1', 2], [null, 0]]) {
    const r = decode({ type: 'cursor', x, y });
    assert.equal(r.ok, false);
    assert.equal(r.drop, true);
    assert.equal(r.error, undefined);
  }
});

test('pickEnvelope no modifica la operación original', () => {
  const original = Object.freeze({ opId: 'a', type: 'delete', elementId: 'e', payload: {}, baseVersion: 3, extra: 1 });
  const env = pickEnvelope(original);
  assert.equal(env.extra, undefined);
  assert.equal(original.extra, 1);
});
