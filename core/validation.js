// core/validation.js
// Validadores puros. Cada uno devuelve { ok: true } o { ok: false, error: { code, message, field? } }.
// No lanzan excepciones ni consultan el reloj, la red o el DOM.

import { getElement } from './state.js';

export const LIMITS = Object.freeze({
  canvas: Object.freeze({ width: 4000, height: 3000 }),
  size: Object.freeze({ min: 20, max: 2000 }),
  textMaxLength: 500,
});

// Trazo libre (lápiz). Los puntos van relativos a la caja del elemento, con un decimal como máximo.
export const STROKE_LIMITS = Object.freeze({
  widthMin: 1,
  widthMax: 24,
  maxPoints: 500,
  minPoints: 2,
});

export const ELEMENT_TYPES = Object.freeze(['note', 'rect', 'ellipse', 'connector', 'stroke']);

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export const ok = () => ({ ok: true });

export const fail = (code, message, field) => ({
  ok: false,
  error: field === undefined ? { code, message } : { code, message, field },
});

// Orden superior: combina validadores y se detiene en el primero que falle
export const pipeline = (...validators) => (input) => {
  for (const validate of validators) {
    const check = validate(input);
    if (!check.ok) return check;
  }
  return ok();
};

export const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

export const validateId = (id, field = 'elementId') =>
  (typeof id === 'string' && ID_PATTERN.test(id)
    ? ok()
    : fail('INVALID_ID', 'Identificador inválido: de 1 a 64 caracteres A-Z, a-z, 0-9, _ o -', field));

export const validateElementType = (type) =>
  (ELEMENT_TYPES.includes(type) ? ok() : fail('INVALID_TYPE', 'Tipo de elemento no válido', 'type'));

const isNonNegativeFinite = (n) => Number.isFinite(n) && n >= 0;
const isValidDimension = (n) => Number.isFinite(n) && n >= LIMITS.size.min && n <= LIMITS.size.max;

export const validateCoords = (x, y) => {
  if (!isNonNegativeFinite(x)) return fail('INVALID_COORDS', 'x debe ser un número finito no negativo', 'x');
  if (!isNonNegativeFinite(y)) return fail('INVALID_COORDS', 'y debe ser un número finito no negativo', 'y');
  return ok();
};

const sizeMessage = `Las dimensiones deben estar entre ${LIMITS.size.min} y ${LIMITS.size.max}`;

export const validateSize = (width, height) => {
  if (!isValidDimension(width)) return fail('INVALID_SIZE', sizeMessage, 'width');
  if (!isValidDimension(height)) return fail('INVALID_SIZE', sizeMessage, 'height');
  return ok();
};

// El elemento completo debe quedar dentro del lienzo; tocar el borde es válido
export const validateWithinCanvas = (x, y, width, height) =>
  (x + width <= LIMITS.canvas.width && y + height <= LIMITS.canvas.height
    ? ok()
    : fail('OUT_OF_BOUNDS', 'El elemento debe quedar completamente dentro del lienzo de 4000 × 3000'));

export const validateText = (text) =>
  (typeof text === 'string' && [...text].length <= LIMITS.textMaxLength
    ? ok()
    : fail('INVALID_TEXT', `El texto debe tener como máximo ${LIMITS.textMaxLength} caracteres`, 'text'));

export const validateColor = (color) =>
  (typeof color === 'string' && COLOR_PATTERN.test(color)
    ? ok()
    : fail('INVALID_COLOR', 'El color debe tener formato #RRGGBB', 'color'));

// Los trazos no son extremos de conectores (tipos existentes sin cambios)
const NOT_ENDPOINT = Object.freeze(['connector', 'stroke']);

const endpointCheck = (state, id, field) => {
  const idCheck = validateId(id, field);
  if (!idCheck.ok) return idCheck;
  const target = getElement(state, id);
  if (target === undefined || NOT_ENDPOINT.includes(target.type)) {
    return fail('INVALID_CONNECTION', `${field} debe apuntar a un elemento existente que no sea un conector ni un trazo`, field);
  }
  return ok();
};

// Un conector une dos elementos existentes, que no sean conectores y que sean distintos
export const validateConnection = (state, fromId, toId) => {
  const from = endpointCheck(state, fromId, 'fromId');
  if (!from.ok) return from;
  const to = endpointCheck(state, toId, 'toId');
  if (!to.ok) return to;
  return fromId === toId
    ? fail('INVALID_CONNECTION', 'Un conector no puede unir un elemento consigo mismo', 'toId')
    : ok();
};

// Campos que acepta create por tipo (contrato §3). id, createdBy y version nunca se aceptan.
const SHAPE_FIELDS = Object.freeze({
  required: Object.freeze(['x', 'y', 'width', 'height', 'color']),
  optional: Object.freeze(['text']),
});
const CONNECTOR_FIELDS = Object.freeze({
  required: Object.freeze(['fromId', 'toId', 'color']),
  optional: Object.freeze([]),
});
const STROKE_FIELDS = Object.freeze({
  required: Object.freeze(['x', 'y', 'width', 'height', 'color', 'strokeWidth', 'points']),
  optional: Object.freeze([]),
});
export const CREATE_FIELDS = Object.freeze({
  note: SHAPE_FIELDS,
  rect: SHAPE_FIELDS,
  ellipse: SHAPE_FIELDS,
  connector: CONNECTOR_FIELDS,
  stroke: STROKE_FIELDS,
});

export const validateStrokeWidth = (strokeWidth) =>
  (Number.isInteger(strokeWidth) && strokeWidth >= STROKE_LIMITS.widthMin && strokeWidth <= STROKE_LIMITS.widthMax
    ? ok()
    : fail('INVALID_STROKE', `El grosor debe ser un entero entre ${STROKE_LIMITS.widthMin} y ${STROKE_LIMITS.widthMax}`, 'strokeWidth'));

// Un punto es [x, y] dentro de la caja, con un decimal como máximo
const isTenth = (n) => Math.abs(n * 10 - Math.round(n * 10)) < 1e-6;
const isValidPoint = (p, width, height) =>
  Array.isArray(p) && p.length === 2
  && Number.isFinite(p[0]) && Number.isFinite(p[1])
  && p[0] >= 0 && p[0] <= width && p[1] >= 0 && p[1] <= height
  && isTenth(p[0]) && isTenth(p[1]);

export const validatePoints = (points, width, height) => {
  if (!Array.isArray(points)) return fail('INVALID_POINTS', 'points debe ser una lista de puntos [x, y]', 'points');
  if (points.length < STROKE_LIMITS.minPoints || points.length > STROKE_LIMITS.maxPoints) {
    return fail('INVALID_POINTS', `Un trazo debe tener entre ${STROKE_LIMITS.minPoints} y ${STROKE_LIMITS.maxPoints} puntos`, 'points');
  }
  return points.every((p) => isValidPoint(p, width, height))
    ? ok()
    : fail('INVALID_POINTS', 'Cada punto debe estar dentro de la caja del trazo y tener un decimal como máximo', 'points');
};

const checkType = (element) => validateElementType(element.type);

const checkKeys = (element) => {
  const { required, optional } = CREATE_FIELDS[element.type];
  const allowed = ['type', ...required, ...optional];
  const unknown = Object.keys(element).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    return fail('INVALID_PAYLOAD', `El campo "${unknown}" no se acepta al crear un ${element.type}`, unknown);
  }
  const missing = required.find((key) => !Object.hasOwn(element, key));
  if (missing !== undefined) return fail('INVALID_PAYLOAD', `Falta el campo obligatorio "${missing}"`, missing);
  return ok();
};

const checkValues = (element) => {
  if (element.type === 'connector') return validateColor(element.color);
  if (element.type === 'stroke') {
    return pipeline(
      (e) => validateCoords(e.x, e.y),
      (e) => validateSize(e.width, e.height),
      (e) => validateColor(e.color),
      (e) => validateStrokeWidth(e.strokeWidth),
      (e) => validatePoints(e.points, e.width, e.height),
    )(element);
  }
  return pipeline(
    (e) => validateCoords(e.x, e.y),
    (e) => validateSize(e.width, e.height),
    (e) => (Object.hasOwn(e, 'text') ? validateText(e.text) : ok()),
    (e) => validateColor(e.color),
  )(element);
};

// Forma y valores de un elemento nuevo; no depende del estado de la sala
export const validateElementData = pipeline(checkType, checkKeys, checkValues);
