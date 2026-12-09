// tests/drawing-core.test.js
// Pruebas del tipo «stroke» (trazo libre) en el núcleo: validación, aplicación, movimiento,
// borrado e idempotencia. Los tipos existentes se comprueban para asegurar compatibilidad.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState } from '../core/state.js';
import { applyOperation, validateOperation } from '../core/operations.js';
import { validateElementData, STROKE_LIMITS } from '../core/validation.js';
import { createRegistry, processOperation } from '../core/conflicts.js';

const meta = { author: { userId: 'u-1', name: 'Ana' }, timestamp: 1000 };

// Congela recursivamente: cualquier mutación de los argumentos lanza error en modo estricto
const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
};

const strokeElement = (overrides = {}) => ({
  type: 'stroke',
  x: 100,
  y: 100,
  width: 40,
  height: 20,
  color: '#FF0000',
  strokeWidth: 4,
  points: [[0, 0], [10, 5], [20, 10]],
  ...overrides,
});

const createOp = (elementId, element, opId = `op-${elementId}`) =>
  ({ opId, type: 'create', elementId, payload: { element }, baseVersion: 0 });

const withStroke = (id = 's1') => {
  const r = applyOperation(createInitialState(), createOp(id, strokeElement()), meta);
  assert.equal(r.ok, true);
  return r.state;
};

test('STROKE_LIMITS: grosor 1 a 24, 500 puntos como máximo', () => {
  assert.deepEqual(STROKE_LIMITS, { widthMin: 1, widthMax: 24, maxPoints: 500, minPoints: 2 });
});

test('un trazo válido se acepta y se guarda con sus puntos y grosor', () => {
  const op = deepFreeze(createOp('s1', strokeElement()));
  const r = applyOperation(createInitialState(), op, meta);
  assert.equal(r.ok, true);
  const el = r.state.elements.s1;
  assert.equal(el.type, 'stroke');
  assert.equal(el.strokeWidth, 4);
  assert.deepEqual(el.points, [[0, 0], [10, 5], [20, 10]]);
  assert.equal(el.createdBy, 'u-1');
  assert.equal(el.version, 1);
  assert.equal(r.state.version, 1);
  assert.equal(r.state.history.at(-1).type, 'create');
});

test('el estado no comparte los arrays de puntos con la operación', () => {
  const op = createOp('s1', strokeElement());
  const r = applyOperation(createInitialState(), op, meta);
  assert.notEqual(r.state.elements.s1.points, op.payload.element.points);
  assert.notEqual(r.state.elements.s1.points[0], op.payload.element.points[0]);
});

test('límites de grosor y de número de puntos: extremos válidos', () => {
  assert.equal(validateElementData(strokeElement({ strokeWidth: 1 })).ok, true);
  assert.equal(validateElementData(strokeElement({ strokeWidth: 24 })).ok, true);
  const many = Array.from({ length: 500 }, (_, i) => [i % 40, 0]);
  assert.equal(validateElementData(strokeElement({ points: many })).ok, true);
});

test('validación: rechaza grosor, puntos, forma y color inválidos', () => {
  const cases = [
    [strokeElement({ strokeWidth: 0 }), 'INVALID_STROKE'],
    [strokeElement({ strokeWidth: 25 }), 'INVALID_STROKE'],
    [strokeElement({ strokeWidth: 2.5 }), 'INVALID_STROKE'],
    [strokeElement({ strokeWidth: '4' }), 'INVALID_STROKE'],
    [strokeElement({ points: [[0, 0]] }), 'INVALID_POINTS'],
    [strokeElement({ points: Array.from({ length: 501 }, () => [1, 1]) }), 'INVALID_POINTS'],
    [strokeElement({ points: [[0, 0], [41, 5]] }), 'INVALID_POINTS'],
    [strokeElement({ points: [[0, 0], [-1, 5]] }), 'INVALID_POINTS'],
    [strokeElement({ points: [[0, 0], [1.25, 5]] }), 'INVALID_POINTS'],
    [strokeElement({ points: 'no es una lista' }), 'INVALID_POINTS'],
    [strokeElement({ points: [[0, 0], [1, 1, 1]] }), 'INVALID_POINTS'],
    [strokeElement({ width: 10 }), 'INVALID_SIZE'],
    [strokeElement({ color: 'rojo' }), 'INVALID_COLOR'],
  ];
  for (const [element, code] of cases) {
    const r = validateElementData(element);
    assert.equal(r.ok, false, `debería rechazar ${JSON.stringify(element).slice(0, 80)}`);
    assert.equal(r.error.code, code);
  }
});

test('validación: campos no permitidos o faltantes en un trazo', () => {
  const withText = validateElementData(strokeElement({ text: 'hola' }));
  assert.equal(withText.ok, false);
  assert.equal(withText.error.code, 'INVALID_PAYLOAD');

  const { strokeWidth, ...withoutWidth } = strokeElement();
  const missing = validateElementData(withoutWidth);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'INVALID_PAYLOAD');
});

test('fuera del lienzo: un trazo que sale de 4000 × 3000 se rechaza', () => {
  const r = validateOperation(createInitialState(), createOp('s1', strokeElement({ x: 3990 })));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'OUT_OF_BOUNDS');
});

test('update: solo el color de un trazo es editable', () => {
  const state = withStroke();
  const color = applyOperation(state, {
    opId: 'u1', type: 'update', elementId: 's1', payload: { changes: { color: '#00FF00' } }, baseVersion: 1,
  }, meta);
  assert.equal(color.ok, true);
  assert.equal(color.state.elements.s1.color, '#00FF00');
  assert.deepEqual(color.state.elements.s1.points, [[0, 0], [10, 5], [20, 10]]);

  for (const changes of [{ strokeWidth: 8 }, { points: [[0, 0], [1, 1]] }, { width: 60 }, { text: 'x' }]) {
    const r = validateOperation(state, { opId: `u-${Object.keys(changes)[0]}`, type: 'update', elementId: 's1', payload: { changes }, baseVersion: 1 });
    assert.equal(r.ok, false, `debería rechazar ${Object.keys(changes)[0]}`);
    assert.equal(r.error.code, 'INVALID_PAYLOAD');
  }
});

test('move: un trazo se mueve y conserva sus puntos relativos', () => {
  const state = withStroke();
  const r = applyOperation(state, {
    opId: 'm1', type: 'move', elementId: 's1', payload: { x: 300, y: 200 }, baseVersion: 1,
  }, meta);
  assert.equal(r.ok, true);
  assert.equal(r.state.elements.s1.x, 300);
  assert.equal(r.state.elements.s1.y, 200);
  assert.deepEqual(r.state.elements.s1.points, [[0, 0], [10, 5], [20, 10]]);
});

test('move: un trazo no puede salir del lienzo', () => {
  const r = validateOperation(withStroke(), {
    opId: 'm2', type: 'move', elementId: 's1', payload: { x: 3990, y: 0 }, baseVersion: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'OUT_OF_BOUNDS');
});

test('delete: un trazo se borra por completo y queda en removedIds', () => {
  const r = applyOperation(withStroke(), {
    opId: 'd1', type: 'delete', elementId: 's1', payload: {}, baseVersion: 1,
  }, meta);
  assert.equal(r.ok, true);
  assert.equal(r.state.elements.s1, undefined);
  assert.deepEqual(r.state.history.at(-1).removedIds, ['s1']);
});

test('un conector no puede unir un trazo; sí sigue uniendo notas', () => {
  let state = withStroke();
  const note = applyOperation(state, createOp('n1', {
    type: 'note', x: 10, y: 10, width: 100, height: 80, color: '#FFE08A', text: '',
  }), meta);
  state = note.state;
  const toStroke = validateOperation(state, createOp('c1', {
    type: 'connector', fromId: 'n1', toId: 's1', color: '#333333',
  }));
  assert.equal(toStroke.ok, false);
  assert.equal(toStroke.error.code, 'INVALID_CONNECTION');

  state = applyOperation(state, createOp('n2', {
    type: 'note', x: 300, y: 10, width: 100, height: 80, color: '#FFE08A', text: '',
  }), meta).state;
  const toNote = applyOperation(state, createOp('c2', {
    type: 'connector', fromId: 'n1', toId: 'n2', color: '#333333',
  }), meta);
  assert.equal(toNote.ok, true);
});

test('los tipos existentes no aceptan el campo de grosor (compatibilidad)', () => {
  const r = validateElementData({
    type: 'note', x: 10, y: 10, width: 100, height: 80, color: '#FFE08A', text: '', strokeWidth: 4,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'INVALID_PAYLOAD');
});

test('idempotencia: reenviar el mismo trazo con el mismo opId responde DUPLICATE_OP', () => {
  const op = deepFreeze(createOp('s1', strokeElement(), 'op-stroke-1'));
  const first = processOperation(createInitialState(), createRegistry(), op, meta);
  assert.equal(first.ok, true);
  const again = processOperation(first.state, first.registry, op, meta);
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'DUPLICATE_OP');
});

test('determinismo: el mismo trazo sobre el mismo estado produce el mismo resultado', () => {
  const op = createOp('s1', strokeElement());
  const a = applyOperation(createInitialState(), op, meta);
  const b = applyOperation(createInitialState(), op, meta);
  assert.deepEqual(a, b);
});
