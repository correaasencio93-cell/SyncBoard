// core/operations.js
// Validación y aplicación de operaciones sobre el estado de una sala.
// Cada operación validada produce un estado nuevo; el original no cambia.
// La versión y el historial los añade el núcleo; author y timestamp llegan en meta desde el servidor.

import { getConnectorsOf, getElement, withoutElements, appendHistory } from './state.js';
import {
  ok,
  fail,
  pipeline,
  isPlainObject,
  isNonEmptyString,
  validateId,
  validateElementData,
  validateCoords,
  validateWithinCanvas,
  validateText,
  validateColor,
  validateSize,
  validateConnection,
} from './validation.js';

const has = (obj, key) => Object.hasOwn(obj, key);

// Campos que update puede cambiar por tipo (contrato §3). Nunca id, type, createdBy ni version.
const EDITABLE_FIELDS = Object.freeze({
  note: Object.freeze(['color', 'text', 'width', 'height']),
  rect: Object.freeze(['color', 'text', 'width', 'height']),
  ellipse: Object.freeze(['color', 'text', 'width', 'height']),
  connector: Object.freeze(['color', 'fromId', 'toId']),
  // Un trazo solo cambia de color: su forma (puntos y grosor) es inmutable
  stroke: Object.freeze(['color']),
});

// Envoltorio común: forma de la operación, opId, tipo conocido
const checkEnvelope = (op) => (isPlainObject(op) ? ok() : fail('INVALID_PAYLOAD', 'La operación debe ser un objeto'));

const checkOpId = (op) =>
  (isNonEmptyString(op.opId) ? ok() : fail('INVALID_ID', 'opId debe ser una cadena no vacía', 'opId'));

const checkOperationType = (op) =>
  (['create', 'update', 'move', 'delete'].includes(op.type)
    ? ok()
    : fail('UNKNOWN_OPERATION', 'Tipo de operación no reconocido', 'type'));

const requirePayloadObject = (op) =>
  (isPlainObject(op.payload) ? ok() : fail('INVALID_PAYLOAD', 'El payload debe ser un objeto', 'payload'));

// El payload de create y update envuelve sus datos: { element } o { changes }
const requireWrapper = (op, key) => {
  const payloadCheck = requirePayloadObject(op);
  if (!payloadCheck.ok) return payloadCheck;
  const extra = Object.keys(op.payload).find((k) => k !== key);
  if (extra !== undefined) return fail('INVALID_PAYLOAD', `El payload solo acepta el campo "${key}"`, extra);
  return isPlainObject(op.payload[key])
    ? ok()
    : fail('INVALID_PAYLOAD', `"${key}" debe ser un objeto`, key);
};

const requireExisting = (state, id) =>
  (getElement(state, id) !== undefined
    ? ok()
    : fail('ELEMENT_NOT_FOUND', 'El elemento no existe', 'elementId'));

const validateCreate = (state, op) => {
  const idCheck = validateId(op.elementId);
  if (!idCheck.ok) return idCheck;
  const wrapCheck = requireWrapper(op, 'element');
  if (!wrapCheck.ok) return wrapCheck;
  if (getElement(state, op.elementId) !== undefined) {
    return fail('DUPLICATE_ID', 'Ya existe un elemento con ese id', 'elementId');
  }
  const element = op.payload.element;
  const dataCheck = validateElementData(element);
  if (!dataCheck.ok) return dataCheck;
  if (element.type === 'connector') return validateConnection(state, element.fromId, element.toId);
  return validateWithinCanvas(element.x, element.y, element.width, element.height);
};

const validateUpdate = (state, op) => {
  const idCheck = validateId(op.elementId);
  if (!idCheck.ok) return idCheck;
  const wrapCheck = requireWrapper(op, 'changes');
  if (!wrapCheck.ok) return wrapCheck;
  const existing = requireExisting(state, op.elementId);
  if (!existing.ok) return existing;

  const element = getElement(state, op.elementId);
  const changes = op.payload.changes;
  const keys = Object.keys(changes);
  if (keys.length === 0) return fail('INVALID_PAYLOAD', 'La actualización no contiene cambios', 'payload');

  const badKey = keys.find((key) => !EDITABLE_FIELDS[element.type].includes(key));
  if (badKey !== undefined) {
    return fail('INVALID_PAYLOAD', `El campo "${badKey}" no se puede editar en un ${element.type}`, badKey);
  }

  const merged = { ...element, ...changes };

  if (element.type === 'connector') {
    if (has(changes, 'color')) {
      const colorCheck = validateColor(merged.color);
      if (!colorCheck.ok) return colorCheck;
    }
    if (has(changes, 'fromId') || has(changes, 'toId')) {
      return validateConnection(state, merged.fromId, merged.toId);
    }
    return ok();
  }

  if (has(changes, 'color')) {
    const colorCheck = validateColor(merged.color);
    if (!colorCheck.ok) return colorCheck;
  }
  if (has(changes, 'text')) {
    const textCheck = validateText(merged.text);
    if (!textCheck.ok) return textCheck;
  }
  if (has(changes, 'width') || has(changes, 'height')) {
    const sizeCheck = validateSize(merged.width, merged.height);
    if (!sizeCheck.ok) return sizeCheck;
  }
  return validateWithinCanvas(merged.x, merged.y, merged.width, merged.height);
};

const validateMove = (state, op) => {
  const idCheck = validateId(op.elementId);
  if (!idCheck.ok) return idCheck;
  const payloadCheck = requirePayloadObject(op);
  if (!payloadCheck.ok) return payloadCheck;
  const existing = requireExisting(state, op.elementId);
  if (!existing.ok) return existing;

  const element = getElement(state, op.elementId);
  if (element.type === 'connector') {
    return fail('INVALID_TARGET', 'Los conectores no se mueven: su posición depende de los elementos que unen', 'elementId');
  }

  const keys = Object.keys(op.payload).sort();
  if (keys.length !== 2 || keys[0] !== 'x' || keys[1] !== 'y') {
    return fail('INVALID_PAYLOAD', 'La operación move solo acepta los campos x e y', 'payload');
  }
  const coordsCheck = validateCoords(op.payload.x, op.payload.y);
  if (!coordsCheck.ok) return coordsCheck;
  return validateWithinCanvas(op.payload.x, op.payload.y, element.width, element.height);
};

const validateDelete = (state, op) => {
  const idCheck = validateId(op.elementId);
  if (!idCheck.ok) return idCheck;
  const payloadCheck = requirePayloadObject(op);
  if (!payloadCheck.ok) return payloadCheck;
  const existing = requireExisting(state, op.elementId);
  if (!existing.ok) return existing;
  return Object.keys(op.payload).length === 0
    ? ok()
    : fail('INVALID_PAYLOAD', 'La operación delete no acepta campos en el payload', 'payload');
};

const VALIDATORS = Object.freeze({
  create: validateCreate,
  update: validateUpdate,
  move: validateMove,
  delete: validateDelete,
});

// Valida la operación completa contra el estado actual. No modifica nada.
export const validateOperation = (state, op) =>
  pipeline(
    checkEnvelope,
    checkOpId,
    checkOperationType,
    (o) => VALIDATORS[o.type](state, o),
  )(op);

// Transformaciones puras: reciben (state, op, meta, version) y devuelven los cambios de elementos.
const buildElement = (op, meta, version) => {
  const p = op.payload.element;
  const base = { id: op.elementId, type: p.type, color: p.color, createdBy: meta.author.userId, version };
  if (p.type === 'connector') return { ...base, fromId: p.fromId, toId: p.toId };
  if (p.type === 'stroke') {
    return {
      ...base,
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
      strokeWidth: p.strokeWidth,
      points: p.points.map(([px, py]) => [px, py]), // copia: el estado no comparte arrays con la operación
    };
  }
  return {
    ...base,
    x: p.x,
    y: p.y,
    width: p.width,
    height: p.height,
    text: has(p, 'text') ? p.text : '',
  };
};

const createTransform = (state, op, meta, version) => ({
  elements: { ...state.elements, [op.elementId]: buildElement(op, meta, version) },
});

const updateTransform = (state, op, meta, version) => ({
  elements: {
    ...state.elements,
    [op.elementId]: { ...state.elements[op.elementId], ...op.payload.changes, version },
  },
});

const moveTransform = (state, op, meta, version) => ({
  elements: {
    ...state.elements,
    [op.elementId]: { ...state.elements[op.elementId], x: op.payload.x, y: op.payload.y, version },
  },
});

// Borrado en cascada: el elemento y sus conectores desaparecen en una sola operación
const deleteTransform = (state, op) => {
  const removedIds = [op.elementId, ...getConnectorsOf(state, op.elementId).map((c) => c.id)];
  return { elements: withoutElements(state.elements, removedIds), removedIds };
};

// Higher-order: sube la versión de la sala en una unidad y la pasa a la transformación
export const withVersionBump = (transform) => (state, op, meta) => {
  const version = state.version + 1;
  return { ...transform(state, op, meta, version), version };
};

// Higher-order: añade la entrada de historial (máximo MAX_HISTORY, ver state.js)
export const withHistory = (transform) => (state, op, meta) => {
  const change = transform(state, op, meta);
  const entry = {
    version: change.version,
    opId: op.opId,
    type: op.type,
    elementId: op.elementId,
    author: { userId: meta.author.userId, name: meta.author.name },
    timestamp: meta.timestamp,
  };
  if (change.removedIds !== undefined) entry.removedIds = change.removedIds;
  return {
    version: change.version,
    elements: change.elements,
    history: appendHistory(state.history, entry),
  };
};

const COMMIT = Object.freeze({
  create: withHistory(withVersionBump(createTransform)),
  update: withHistory(withVersionBump(updateTransform)),
  move: withHistory(withVersionBump(moveTransform)),
  delete: withHistory(withVersionBump(deleteTransform)),
});

// Valida y aplica una operación. Devuelve { ok: true, state } o el error de validación.
export const applyOperation = (state, op, meta) => {
  const check = validateOperation(state, op);
  if (!check.ok) return check;
  return { ok: true, state: COMMIT[op.type](state, op, meta) };
};

// Versiones por tipo: solo aplican si la operación es de ese tipo
const onlyType = (type) => (state, op, meta) =>
  (isPlainObject(op) && op.type === type
    ? applyOperation(state, op, meta)
    : fail('UNKNOWN_OPERATION', `Se esperaba una operación de tipo ${type}`, 'type'));

export const createElement = onlyType('create');
export const updateElement = onlyType('update');
export const moveElement = onlyType('move');
export const deleteElement = onlyType('delete');
