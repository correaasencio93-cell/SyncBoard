// tests/domain-contract.test.js
// Pruebas de CONTRATO entre el servidor y el núcleo funcional (contrato v3.1,
// secciones 2, 3, 6, 9, 10 y 12).
//
// Verifican lo que el servidor necesita de server/domain.js:
// createInitialState, createRegistry, processOperation y reconcileOps.
// Hoy corren contra el stub. Cuando domain.js re-exporte core/, las mismas
// pruebas verifican el código real de Tamara, incluidas las de validación
// que el stub no implementa (las marcadas con skip: IS_STUB).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../server/domain.js';

const { createInitialState, createRegistry, processOperation, reconcileOps } = domain;
const IS_STUB = domain.IS_STUB === true;
const onlyRealCore = { skip: IS_STUB && 'el stub no implementa esta validación; se ejecuta con core/' };

// ---------- utilidades ----------

// Congela en profundidad: si el core muta un argumento, lanza TypeError (modo estricto)
const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
};

const metaOf = (userId = 'u-1', name = 'Jean', timestamp = 1_796_172_005_000) =>
  deepFreeze({ author: { userId, name }, timestamp });

const noteOp = (opId, id, extra = {}) => ({
  opId, type: 'create', elementId: id, baseVersion: 0,
  payload: { element: { type: 'note', x: 100, y: 100, width: 160, height: 100, color: '#FFE08A', text: 'Hola', ...extra } },
});
const rectOp = (opId, id) => ({
  opId, type: 'create', elementId: id, baseVersion: 0,
  payload: { element: { type: 'rect', x: 400, y: 100, width: 120, height: 80, color: '#2E86AB' } },
});
const connectorOp = (opId, id, fromId, toId) => ({
  opId, type: 'create', elementId: id, baseVersion: 0,
  payload: { element: { type: 'connector', fromId, toId, color: '#333333' } },
});
const moveOp = (opId, id, x, y, baseVersion = 0) =>
  ({ opId, type: 'move', elementId: id, payload: { x, y }, baseVersion });
const updateOp = (opId, id, changes, baseVersion = 0) =>
  ({ opId, type: 'update', elementId: id, payload: { changes }, baseVersion });
const deleteOp = (opId, id, baseVersion = 0) =>
  ({ opId, type: 'delete', elementId: id, payload: {}, baseVersion });

// Aplica una secuencia de operaciones que deben aceptarse
const applyAll = (ops, meta = metaOf()) => ops.reduce((acc, op) => {
  const r = processOperation(acc.state, acc.registry, deepFreeze(op), meta);
  assert.equal(r.ok, true, `se esperaba aceptar ${op.opId}: ${JSON.stringify(r.error)}`);
  return { state: deepFreeze(r.state), registry: deepFreeze(r.registry) };
}, { state: deepFreeze(createInitialState()), registry: deepFreeze(createRegistry()) });

const rejectCode = (acc, op, meta = metaOf()) => {
  const r = processOperation(acc.state, acc.registry, deepFreeze(op), meta);
  assert.equal(r.ok, false, `se esperaba rechazar ${op.opId}`);
  assert.equal(typeof r.error.message, 'string');
  return r.error.code;
};

// ---------- forma de las funciones ----------

test('contrato: createInitialState devuelve el estado inicial y uno nuevo en cada llamada', () => {
  assert.deepEqual(createInitialState(), { version: 0, elements: {}, history: [] });
  assert.notEqual(createInitialState(), createInitialState());
});

test('contrato: createRegistry devuelve un registro vacío con floor 0', () => {
  const r = createRegistry();
  assert.deepEqual(r.order, []);
  assert.equal(r.floor, 0);
  assert.equal(typeof r.versions, 'object');
  assert.notEqual(createRegistry(), createRegistry());
});

test('contrato: processOperation aceptada → { ok, state, registry } con versión +1', () => {
  const s0 = deepFreeze(createInitialState());
  const r0 = deepFreeze(createRegistry());
  const r = processOperation(s0, r0, deepFreeze(noteOp('op-1', 'e-1')), metaOf('u-7', 'Tamara', 1234));
  assert.equal(r.ok, true);
  assert.equal(r.state.version, 1);
  // el servidor arma op:accepted con result.state.version
  assert.equal(r.state.elements['e-1'].version, 1);
  assert.equal(r.state.elements['e-1'].createdBy, 'u-7');
  assert.equal(r.state.elements['e-1'].id, 'e-1');
  assert.equal(r.registry.versions['op-1'], 1);
  // los argumentos no cambian (si se mutaran, deepFreeze habría lanzado TypeError)
  assert.deepEqual(s0, { version: 0, elements: {}, history: [] });
});

test('contrato: la entrada de historial usa author y timestamp del meta (el core no lee el reloj)', () => {
  const { state } = applyAll([noteOp('op-1', 'e-1')], metaOf('u-7', 'Tamara', 42));
  const entry = state.history.at(-1);
  assert.equal(entry.version, 1);
  assert.equal(entry.opId, 'op-1');
  assert.equal(entry.type, 'create');
  assert.equal(entry.elementId, 'e-1');
  assert.deepEqual(entry.author, { userId: 'u-7', name: 'Tamara' });
  assert.equal(entry.timestamp, 42);
});

test('contrato: processOperation es determinista (mismas entradas → mismo resultado)', () => {
  const s0 = deepFreeze(createInitialState());
  const r0 = deepFreeze(createRegistry());
  const op = deepFreeze(noteOp('op-1', 'e-1'));
  assert.deepEqual(processOperation(s0, r0, op, metaOf()), processOperation(s0, r0, op, metaOf()));
});

test('contrato: una operación rechazada devuelve { ok: false, error } y no registra el opId', () => {
  const acc = applyAll([]);
  const r = processOperation(acc.state, acc.registry, deepFreeze(moveOp('op-x', 'no-existe', 1, 1)), metaOf());
  assert.deepEqual(Object.keys(r).sort(), ['error', 'ok']);
  assert.equal(r.error.code, 'ELEMENT_NOT_FOUND');
  // al no registrarse, el mismo opId puede usarse después con éxito
  const later = applyAll([noteOp('op-x', 'e-1')]);
  assert.equal(later.registry.versions['op-x'], 1);
});

// ---------- duplicados (sección 6) ----------

test('contrato: DUPLICATE_OP con la misma firma y OPID_REUSED con otra', () => {
  const acc = applyAll([noteOp('op-1', 'e-1')]);
  assert.equal(rejectCode(acc, noteOp('op-1', 'e-1')), 'DUPLICATE_OP');
  assert.equal(rejectCode(acc, noteOp('op-1', 'e-2')), 'OPID_REUSED');
});

test('contrato: la firma ignora baseVersion (reintento con otra baseVersion → DUPLICATE_OP)', () => {
  const acc = applyAll([noteOp('op-1', 'e-1')]);
  assert.equal(rejectCode(acc, { ...noteOp('op-1', 'e-1'), baseVersion: 7 }), 'DUPLICATE_OP');
});

test('contrato: la firma no depende del orden de las claves del payload', () => {
  const acc = applyAll([noteOp('op-1', 'e-1')]);
  const reordered = {
    opId: 'op-1', type: 'create', elementId: 'e-1', baseVersion: 0,
    payload: { element: { text: 'Hola', color: '#FFE08A', height: 100, width: 160, y: 100, x: 100, type: 'note' } },
  };
  assert.equal(rejectCode(acc, reordered), 'DUPLICATE_OP');
});

test('contrato: el duplicado se detecta ANTES de validar (opId reutilizado con contenido inválido)', () => {
  const acc = applyAll([noteOp('op-1', 'e-1')]);
  assert.equal(rejectCode(acc, moveOp('op-1', 'no-existe', 1, 1)), 'OPID_REUSED');
});

// ---------- última modificación aceptada (sección 7) ----------

test('contrato: baseVersion es informativa; gana la última operación aceptada', () => {
  const { state } = applyAll([
    noteOp('op-1', 'e-1'),
    moveOp('op-2', 'e-1', 200, 200, 1),
    moveOp('op-3', 'e-1', 300, 300, 1), // misma baseVersion que op-2: también se acepta
  ]);
  assert.equal(state.version, 3);
  assert.equal(state.elements['e-1'].x, 300);
  assert.equal(state.elements['e-1'].y, 300);
  assert.equal(state.elements['e-1'].version, 3);
});

// ---------- cascada (sección 9) ----------

test('contrato: borrar un elemento quita sus conectores en una sola versión, con removedIds ordenado', () => {
  const { state } = applyAll([
    noteOp('o1', 'A'), noteOp('o2', 'B', { x: 400 }), noteOp('o3', 'C', { x: 700 }),
    connectorOp('o4', 'c1', 'A', 'B'), connectorOp('o5', 'c2', 'B', 'C'), connectorOp('o6', 'c3', 'A', 'C'),
    deleteOp('o7', 'B'),
  ]);
  assert.deepEqual(Object.keys(state.elements).sort(), ['A', 'C', 'c3']);
  assert.equal(state.version, 7);
  assert.deepEqual(state.history.at(-1).removedIds, ['B', 'c1', 'c2']);
});

test('contrato: borrar un conector quita solo ese conector', () => {
  const { state } = applyAll([
    noteOp('o1', 'A'), noteOp('o2', 'B', { x: 400 }), connectorOp('o3', 'c1', 'A', 'B'), deleteOp('o4', 'c1'),
  ]);
  assert.deepEqual(Object.keys(state.elements).sort(), ['A', 'B']);
});

// ---------- historial y registro ----------

test('contrato: history conserva solo las últimas 100 entradas; version no depende de su longitud', () => {
  const ops = [noteOp('op-0', 'e-1'), ...Array.from({ length: 120 }, (_, i) => moveOp(`op-${i + 1}`, 'e-1', 100 + (i % 50), 100))];
  const { state } = applyAll(ops);
  assert.equal(state.history.length, 100);
  assert.equal(state.version, 121);
  assert.equal(state.history.at(-1).version, 121);
});

test('contrato: reconcileOps responde en el mismo orden y con registryFloor', () => {
  const { registry } = applyAll([noteOp('a', 'e-1'), moveOp('b', 'e-1', 200, 200)]);
  assert.deepEqual(reconcileOps(registry, ['b', 'zz', 'a']), {
    results: [
      { opId: 'b', status: 'accepted', version: 2 },
      { opId: 'zz', status: 'not_accepted' },
      { opId: 'a', status: 'accepted', version: 1 },
    ],
    registryFloor: 0,
  });
  assert.deepEqual(reconcileOps(registry, []), { results: [], registryFloor: 0 });
});

test('contrato: el registro guarda 5000 operaciones y floor sube con la más antigua conservada', { timeout: 60_000 }, () => {
  // Sin deepFreeze en este bucle: congelar 5000 entradas en cada paso solo haría lenta la prueba
  let acc = { state: createInitialState(), registry: createRegistry() };
  const ops = [noteOp('op-0', 'e-1'), ...Array.from({ length: 5000 }, (_, i) => moveOp(`op-${i + 1}`, 'e-1', 100 + (i % 50), 100))];
  for (const op of ops) {
    const r = processOperation(acc.state, acc.registry, op, metaOf());
    assert.equal(r.ok, true);
    acc = { state: r.state, registry: r.registry };
  }
  const { registry } = acc;
  assert.equal(registry.order.length, 5000);
  assert.equal(registry.floor, 2); // op-0 (versión 1) salió; la más antigua que queda es op-1 (versión 2)
  const { results, registryFloor } = reconcileOps(registry, ['op-0', 'op-1', 'op-5000']);
  assert.equal(registryFloor, 2);
  assert.deepEqual(results.map((r) => r.status), ['not_accepted', 'accepted', 'accepted']);
});

// ---------- validación dentro de processOperation (solo core real) ----------

test('contrato: processOperation valida por dentro y no cambia el registro al rechazar', onlyRealCore, () => {
  const acc = applyAll([noteOp('op-1', 'e-1')]);
  const cases = [
    [noteOp('v1', 'e-2', { color: 'rojo' }), 'INVALID_COLOR'],
    [noteOp('v2', 'e-3', { width: 5 }), 'INVALID_SIZE'],
    [noteOp('v3', 'e-4', { x: 3990 }), 'OUT_OF_BOUNDS'],
    [noteOp('v4', 'e-5', { text: 'x'.repeat(501) }), 'INVALID_TEXT'],
    [{ ...noteOp('v5', 'e-6'), payload: { element: { type: 'star', x: 1, y: 1, width: 50, height: 50, color: '#000000' } } }, 'INVALID_TYPE'],
    [updateOp('v6', 'e-1', { x: 5 }), 'INVALID_PAYLOAD'],
    [updateOp('v7', 'e-1', {}), 'INVALID_PAYLOAD'],
    [connectorOp('v8', 'c-1', 'e-1', 'no-existe'), 'INVALID_CONNECTION'],
    [{ opId: 'v9', type: 'rotate', elementId: 'e-1', payload: {}, baseVersion: 0 }, 'UNKNOWN_OPERATION'],
    [noteOp('v10', 'e-1'), 'DUPLICATE_ID'],
  ];
  for (const [op, code] of cases) {
    const r = processOperation(acc.state, acc.registry, deepFreeze(op), metaOf());
    assert.equal(r.ok, false, `${op.opId} debía rechazarse con ${code}`);
    assert.equal(r.error.code, code, `${op.opId}`);
    assert.equal(acc.registry.versions[op.opId], undefined);
  }
});

test('contrato: move sobre un conector → INVALID_TARGET', () => {
  const acc = applyAll([noteOp('o1', 'A'), rectOp('o2', 'B'), connectorOp('o3', 'c1', 'A', 'B')]);
  assert.equal(rejectCode(acc, moveOp('o4', 'c1', 10, 10)), 'INVALID_TARGET');
});

test('contrato: el cliente no puede fijar createdBy ni version al crear', onlyRealCore, () => {
  const acc = applyAll([]);
  assert.equal(rejectCode(acc, noteOp('o1', 'e-1', { createdBy: 'u-falso' })), 'INVALID_PAYLOAD');
  assert.equal(rejectCode(acc, noteOp('o2', 'e-2', { version: 99 })), 'INVALID_PAYLOAD');
});
