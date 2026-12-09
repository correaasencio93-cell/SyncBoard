// server/protocol.js
// Validación de los mensajes cliente → servidor (contrato v3.2, sección 4).
// Funciones puras: reciben texto u objetos y devuelven resultados, sin red ni reloj.
// Solo revisan la FORMA del mensaje; las reglas del dominio las valida core/.

export const LIMITS = Object.freeze({
  maxPayloadBytes: 32 * 1024,
  userName: { min: 1, max: 20 },
  idLength: { min: 1, max: 64 },
  maxPendingOpIds: 200,
  canvas: { width: 4000, height: 3000 },
});

export const ROOM_CODE_PATTERN = /^[A-Z0-9]{6}$/;

export const CLIENT_MESSAGE_TYPES = Object.freeze(['join', 'op', 'resync', 'cursor', 'typing']);

// Mismo límite que core/ (LIMITS.textMaxLength): el texto temporal nunca supera el de la nota
export const TYPING_TEXT_MAX = 500;

const ok = (message) => ({ ok: true, message });
const fail = (code, message, field) => ({
  ok: false,
  error: field === undefined ? { code, message } : { code, message, field },
});
// Un cursor inválido se descarta sin responder (acuerdo v3.2)
const drop = (reason) => ({ ok: false, drop: true, reason });

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBoundedString = (v, { min, max }) => typeof v === 'string' && v.length >= min && v.length <= max;
const isNonNegativeInteger = (v) => Number.isInteger(v) && v >= 0;

// Texto recibido → objeto con type, o error de protocolo
export const parseMessage = (raw) => {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail('MALFORMED_MESSAGE', 'El mensaje no es JSON válido');
  }
  if (!isPlainObject(data)) return fail('MALFORMED_MESSAGE', 'El mensaje debe ser un objeto JSON');
  if (typeof data.type !== 'string' || !CLIENT_MESSAGE_TYPES.includes(data.type)) {
    // incluye type: 'snapshot', que es un evento interno y no un mensaje de red
    return fail('UNKNOWN_MESSAGE', 'Tipo de mensaje no reconocido', 'type');
  }
  return ok(data);
};

export const validateJoin = (msg) => {
  const user = typeof msg.user === 'string' ? msg.user.trim() : msg.user;
  if (!isBoundedString(user, LIMITS.userName)) {
    return fail('INVALID_USERNAME', 'El nombre debe tener entre 1 y 20 caracteres', 'user');
  }
  if (typeof msg.create !== 'boolean') {
    return fail('MALFORMED_MESSAGE', 'create debe ser true o false', 'create');
  }
  if (msg.create) {
    // al crear una sala se ignoran room y sessionToken
    return ok({ type: 'join', user, create: true });
  }
  if (typeof msg.room !== 'string' || !ROOM_CODE_PATTERN.test(msg.room)) {
    return fail('INVALID_ROOM_CODE', 'El código de sala debe tener 6 caracteres A-Z o 0-9', 'room');
  }
  if (msg.sessionToken !== undefined && !isBoundedString(msg.sessionToken, LIMITS.idLength)) {
    return fail('MALFORMED_MESSAGE', 'sessionToken inválido', 'sessionToken');
  }
  return ok({
    type: 'join',
    user,
    create: false,
    room: msg.room,
    ...(msg.sessionToken !== undefined && { sessionToken: msg.sessionToken }),
  });
};

// Solo los 5 campos del sobre: el cliente no puede colar author, version ni timestamp
export const pickEnvelope = ({ opId, type, elementId, payload, baseVersion }) =>
  ({ opId, type, elementId, payload, baseVersion });

export const validateOp = (msg) => {
  if (!isPlainObject(msg.operation)) {
    return fail('MALFORMED_MESSAGE', 'Falta el objeto operation', 'operation');
  }
  const operation = pickEnvelope(msg.operation);
  if (!isBoundedString(operation.opId, LIMITS.idLength)) {
    return fail('MALFORMED_MESSAGE', 'opId debe ser un texto de 1 a 64 caracteres', 'operation.opId');
  }
  if (!isNonNegativeInteger(operation.baseVersion)) {
    return fail('MALFORMED_MESSAGE', 'baseVersion debe ser un entero mayor o igual a 0', 'operation.baseVersion');
  }
  // type, elementId y payload los valida core/ (processOperation)
  return ok({ type: 'op', operation });
};

export const validateResync = (msg) => {
  if (!isBoundedString(msg.requestId, LIMITS.idLength)) {
    return fail('MALFORMED_MESSAGE', 'requestId debe ser un texto de 1 a 64 caracteres', 'requestId');
  }
  const pending = msg.pendingOpIds ?? [];
  if (!Array.isArray(pending) || pending.length > LIMITS.maxPendingOpIds
      || !pending.every((id) => isBoundedString(id, LIMITS.idLength))) {
    return fail('MALFORMED_MESSAGE', 'pendingOpIds debe ser una lista de hasta 200 opId', 'pendingOpIds');
  }
  return ok({ type: 'resync', requestId: msg.requestId, pendingOpIds: pending });
};

export const validateCursor = (msg) => {
  const { x, y } = msg;
  const { width, height } = LIMITS.canvas;
  const inside = Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= width && y <= height;
  return inside ? ok({ type: 'cursor', x, y }) : drop('cursor fuera del lienzo o no numérico');
};

// Evento temporal de escritura: { noteId, text } al escribir, o { noteId: null } al dejar de escribir.
// No es una operación: no entra en el estado ni en el registro. Un mensaje inválido se descarta sin respuesta.
export const validateTyping = (msg) => {
  if (msg.noteId === null) return ok({ type: 'typing', noteId: null });
  if (!isBoundedString(msg.noteId, LIMITS.idLength)) return drop('noteId inválido');
  if (typeof msg.text !== 'string' || [...msg.text].length > TYPING_TEXT_MAX) {
    return drop('texto de escritura inválido o demasiado largo');
  }
  return ok({ type: 'typing', noteId: msg.noteId, text: msg.text });
};

const VALIDATORS = Object.freeze({
  join: validateJoin,
  op: validateOp,
  resync: validateResync,
  cursor: validateCursor,
  typing: validateTyping,
});

// Valida un mensaje ya parseado según su type
export const validateMessage = (message) => VALIDATORS[message.type](message);

// Composición: parsear → validar según el type
export const decodeClientMessage = (raw) => {
  const parsed = parseMessage(raw);
  return parsed.ok ? validateMessage(parsed.message) : parsed;
};

// Mensajes servidor → cliente que construye la capa de conexión
export const errorMessage = (code, message, field) => ({
  type: 'error',
  error: field === undefined ? { code, message } : { code, message, field },
});
