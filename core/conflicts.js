// core/conflicts.js
// Registro de opIds procesados (idempotencia y reconciliación) y procesamiento de operaciones.
// Funciones puras: el registro nunca se muta; cada cambio devuelve un registro nuevo.

import { applyOperation } from './operations.js';
import { ok, fail, isPlainObject, isNonEmptyString } from './validation.js';

// Retención de opIds aceptados (contrato §7)
export const MAX_PROCESSED_OPS = 5000;

// Registro vacío: order (orden de llegada), versions (opId -> versión), signatures (opId -> firma), floor
export const createRegistry = () => ({ order: [], versions: {}, signatures: {}, floor: 0 });

// JSON canónico: claves ordenadas, sin espacios; undefined se trata como null
const canonical = (value) => {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${members.join(',')}}`;
};

// Firma: solo type, elementId y payload. No incluye baseVersion, opId, author ni timestamp.
export const operationSignature = ({ type, elementId, payload }) => canonical({ type, elementId, payload });

export const isDuplicateOp = (registry, opId) => Object.hasOwn(registry.versions, opId);

const withoutKey = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

// Registra una operación aceptada. Si se supera MAX_PROCESSED_OPS, descarta la más antigua
// y fija floor en la versión de la nueva más antigua conservada.
export const registerOp = (registry, operation, version) => {
  const order = [...registry.order, operation.opId];
  const versions = { ...registry.versions, [operation.opId]: version };
  const signatures = { ...registry.signatures, [operation.opId]: operationSignature(operation) };

  if (order.length <= MAX_PROCESSED_OPS) {
    return { order, versions, signatures, floor: registry.floor };
  }

  const [evicted, ...rest] = order;
  return {
    order: rest,
    versions: withoutKey(versions, evicted),
    signatures: withoutKey(signatures, evicted),
    floor: versions[rest[0]],
  };
};

// Estado de cada opId pendiente del cliente: accepted (con versión) o not_accepted
export const reconcileOps = (registry, opIds) => ({
  results: opIds.map((opId) =>
    (isDuplicateOp(registry, opId)
      ? { opId, status: 'accepted', version: registry.versions[opId] }
      : { opId, status: 'not_accepted' })),
  registryFloor: registry.floor,
});

// Procesa una operación: idempotencia por opId, luego validación y aplicación.
// Un error no cambia ni el estado ni el registro.
export const processOperation = (state, registry, operation, meta) => {
  const idCheck = isPlainObject(operation) && isNonEmptyString(operation.opId)
    ? ok()
    : fail('INVALID_ID', 'opId debe ser una cadena no vacía', 'opId');
  if (!idCheck.ok) return idCheck;

  if (isDuplicateOp(registry, operation.opId)) {
    const same = registry.signatures[operation.opId] === operationSignature(operation);
    return same
      ? fail('DUPLICATE_OP', 'La operación ya fue aceptada')
      : fail('OPID_REUSED', 'El opId ya se usó con otro contenido', 'opId');
  }

  const applied = applyOperation(state, operation, meta);
  if (!applied.ok) return applied;

  return {
    ok: true,
    state: applied.state,
    registry: registerOp(registry, operation, applied.state.version),
  };
};
