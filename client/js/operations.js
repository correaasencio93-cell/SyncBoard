// client/js/operations.js
// Construcción de sobres de operación. Solo los 5 campos del contrato:
// opId, type, elementId, payload y baseVersion. El cliente nunca envía
// author, version ni timestamp: los añade el servidor.

import { LIMITS } from '/core/validation.js';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

const randomSuffix = (length) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => ALPHABET[b % ALPHABET.length]).join('');

// Identificadores dentro de ^[A-Za-z0-9_-]{1,64}$ (core/validation.js)
export const newOpId = () => `op-${randomSuffix(12)}`;
export const newElementId = () => `e-${randomSuffix(12)}`;
export const newRequestId = () => `rq-${randomSuffix(12)}`;

// Clamp a la zona lógica del lienzo. Un elemento debe quedar completo dentro (core/validation.js).
export const fitInCanvas = (x, y, width, height) => ({
  x: Math.min(Math.max(0, Math.round(x)), LIMITS.canvas.width - width),
  y: Math.min(Math.max(0, Math.round(y)), LIMITS.canvas.height - height),
});

const envelope = (type, elementId, payload, baseVersion) =>
  ({ opId: newOpId(), type, elementId, payload, baseVersion });

export const createOp = (elementId, element, baseVersion) => envelope('create', elementId, { element }, baseVersion);
export const updateOp = (elementId, changes, baseVersion) => envelope('update', elementId, { changes }, baseVersion);
export const moveOp = (elementId, x, y, baseVersion) => envelope('move', elementId, { x, y }, baseVersion);
export const deleteOp = (elementId, baseVersion) => envelope('delete', elementId, {}, baseVersion);

// Tamaños por defecto de cada herramienta, dentro de los límites del core (20 a 2000)
export const DEFAULT_SIZE = Object.freeze({
  note: Object.freeze({ width: 220, height: 160 }),
  rect: Object.freeze({ width: 220, height: 140 }),
  ellipse: Object.freeze({ width: 180, height: 140 }),
});

// Elemento nuevo con los campos que acepta create para note, rect y ellipse
export const buildShape = (type, x, y, color) => {
  const { width, height } = DEFAULT_SIZE[type];
  const pos = fitInCanvas(x, y, width, height);
  return { type, x: pos.x, y: pos.y, width, height, color, text: '' };
};
