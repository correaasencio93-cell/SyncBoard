// tests/drawing-client.test.js
// Geometría del trazo libre del cliente (client/js/drawing.js). Lo que el cliente construye
// debe pasar siempre la validación del núcleo, que es la misma que aplica el servidor.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStroke, simplify, limitPoints, clampToCanvas } from '../client/js/drawing.js';
import { createInitialState } from '../core/state.js';
import { validateOperation } from '../core/operations.js';
import { validateElementData, STROKE_LIMITS } from '../core/validation.js';

const op = (element) => ({
  opId: 'op-draw-1', type: 'create', elementId: 'e-draw-1', payload: { element }, baseVersion: 0,
});

const assertBuilt = (points, strokeWidth = 4) => {
  const built = buildStroke({ points, color: '#3366FF', strokeWidth });
  assert.equal(built.ok, true, built.message);
  const check = validateOperation(createInitialState(), op(built.element));
  assert.equal(check.ok, true, JSON.stringify(check.error));
  return built.element;
};

test('simplify: quita puntos alineados y conserva los extremos', () => {
  const line = [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }];
  assert.deepEqual(simplify(line), [{ x: 0, y: 0 }, { x: 10, y: 0 }]);
  const corner = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
  assert.equal(simplify(corner).length, 3);
});

test('limitPoints: respeta el máximo y conserva primero y último', () => {
  const pts = Array.from({ length: 1000 }, (_, i) => ({ x: i, y: 0 }));
  const out = limitPoints(pts, 500);
  assert.equal(out.length, 500);
  assert.deepEqual(out[0], pts[0]);
  assert.deepEqual(out.at(-1), pts.at(-1));
  assert.equal(limitPoints(pts.slice(0, 10), 500).length, 10);
});

test('un clic sin movimiento produce un trazo válido', () => {
  assertBuilt([{ x: 500, y: 500 }]);
});

test('un trazo horizontal o vertical tiene caja mínima de 20 px', () => {
  const h = assertBuilt([{ x: 100, y: 100 }, { x: 140, y: 100 }]);
  assert.ok(h.height >= 20 && h.width >= 20);
  const v = assertBuilt([{ x: 100, y: 100 }, { x: 100, y: 160 }]);
  assert.ok(v.width >= 20 && v.height >= 20);
});

test('trazo en la esquina superior izquierda y en la inferior derecha del lienzo', () => {
  assertBuilt([{ x: 0, y: 0 }, { x: 12, y: 9 }]);
  assertBuilt([{ x: 3999, y: 2999 }, { x: 3990, y: 2995 }]);
});

test('puntos relativos con un decimal, dentro de la caja, y como máximo 500', () => {
  const dense = Array.from({ length: 3000 }, (_, i) => ({
    x: 200 + i * 0.6, // 1800 px de ancho: dentro del máximo de 2000
    y: 300 + Math.sin(i / 20) * 80,
  }));
  const element = assertBuilt(dense, 12);
  assert.ok(element.points.length <= STROKE_LIMITS.maxPoints);
  for (const [px, py] of element.points) {
    assert.ok(px >= 0 && px <= element.width && py >= 0 && py <= element.height);
    assert.ok(Math.abs(px * 10 - Math.round(px * 10)) < 1e-6);
    assert.ok(Math.abs(py * 10 - Math.round(py * 10)) < 1e-6);
  }
});

test('el grosor elegido llega sin cambios al elemento', () => {
  for (const w of [1, 2, 4, 8, 12, 24]) {
    const el = assertBuilt([{ x: 50, y: 50 }, { x: 150, y: 90 }], w);
    assert.equal(el.strokeWidth, w);
  }
});

test('un trazo que supera 2000 px por lado se rechaza en el cliente', () => {
  const built = buildStroke({
    points: [{ x: 0, y: 0 }, { x: 2500, y: 10 }], color: '#000000', strokeWidth: 4,
  });
  assert.equal(built.ok, false);
  assert.match(built.message, /demasiado grande/);
});

test('un trazo de 500 puntos cabe en un mensaje WebSocket de 32 KB', () => {
  const dense = Array.from({ length: 500 }, (_, i) => ({ x: 100 + i * 3, y: 200 + (i % 2) * 40 }));
  const built = buildStroke({ points: dense, color: '#3366FF', strokeWidth: 24 });
  assert.equal(built.ok, true);
  const message = JSON.stringify({
    type: 'op',
    operation: { opId: 'op-draw-1', type: 'create', elementId: 'e-draw-1', payload: { element: built.element }, baseVersion: 0 },
  });
  assert.ok(Buffer.byteLength(message) < 32 * 1024, `mensaje de ${Buffer.byteLength(message)} bytes`);
});

test('el elemento generado es un stroke válido para el núcleo', () => {
  const built = buildStroke({ points: [{ x: 10, y: 10 }, { x: 80, y: 60 }], color: '#00FFAA', strokeWidth: 8 });
  assert.equal(validateElementData(built.element).ok, true);
  assert.equal(built.element.type, 'stroke');
});

test('clampToCanvas: el puntero fuera del lienzo se ajusta al borde', () => {
  assert.deepEqual(clampToCanvas({ x: -5, y: 3100 }), { x: 0, y: 3000 });
  assert.deepEqual(clampToCanvas({ x: 4100, y: 10 }), { x: 4000, y: 10 });
});
