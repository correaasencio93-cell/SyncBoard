// server/domain.js
// Adaptador entre el servidor y el núcleo funcional (core/).
//
// TEMPORAL: mientras Tamara sube core/, este archivo contiene un STUB con las
// mismas firmas de la sección 10 del contrato. Cuando core/ exista, todo este
// archivo se reemplaza por:
//
//   export { createInitialState } from '../core/state.js';
//   export { createRegistry, processOperation, reconcileOps } from '../core/conflicts.js';
//
// El servidor importa SIEMPRE desde aquí, nunca desde core/ directamente,
// para que el cambio sea de un solo archivo.
//
// El stub NO valida todas las reglas del dominio (tipos, tamaños, colores,
// límites del lienzo, campos por tipo): eso es responsabilidad de core/.

// Las pruebas de contrato saltan las reglas de validación que el stub no
// implementa. Al reemplazar este archivo por core/, IS_STUB deja de existir
// y esas pruebas se ejecutan contra el código real.
export const IS_STUB = true;

export const MAX_HISTORY = 100;
export const MAX_PROCESSED_OPS = 5000;

const fail = (code, message, field) => ({
  ok: false,
  error: field === undefined ? { code, message } : { code, message, field },
});

export const createInitialState = () => ({ version: 0, elements: {}, history: [] });

export const createRegistry = () => ({ order: [], versions: {}, signatures: {}, floor: 0 });

// JSON canónico: claves ordenadas, sin espacios
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export const operationSignature = ({ type, elementId, payload }) => canonical({ type, elementId, payload });

export const registerOp = (registry, operation, version) => {
  const order = [...registry.order, operation.opId];
  const versions = { ...registry.versions, [operation.opId]: version };
  const signatures = { ...registry.signatures, [operation.opId]: operationSignature(operation) };
  if (order.length <= MAX_PROCESSED_OPS) return { order, versions, signatures, floor: registry.floor };

  const [oldest, ...rest] = order;
  const { [oldest]: _v, ...keptVersions } = versions;
  const { [oldest]: _s, ...keptSignatures } = signatures;
  return { order: rest, versions: keptVersions, signatures: keptSignatures, floor: keptVersions[rest[0]] };
};

export const reconcileOps = (registry, opIds) => ({
  results: opIds.map((opId) => (opId in registry.versions
    ? { opId, status: 'accepted', version: registry.versions[opId] }
    : { opId, status: 'not_accepted' })),
  registryFloor: registry.floor,
});

// --- applyOperation simplificado (solo para el stub) ---

const withoutKeys = (obj, keys) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

const connectorsOf = (elements, id) => Object.values(elements)
  .filter((e) => e.type === 'connector' && (e.fromId === id || e.toId === id))
  .map((e) => e.id)
  .sort();

const applyOperationStub = (state, operation, meta) => {
  const { type, elementId, payload } = operation;
  if (typeof elementId !== 'string' || elementId.length === 0) return fail('INVALID_ID', 'elementId inválido', 'elementId');
  if (payload === null || typeof payload !== 'object') return fail('INVALID_PAYLOAD', 'Falta payload', 'payload');

  const version = state.version + 1;
  const current = state.elements[elementId];
  let elements;
  let removedIds;

  switch (type) {
    case 'create':
      if (current) return fail('DUPLICATE_ID', 'Ya existe un elemento con ese id', 'elementId');
      if (!payload.element || typeof payload.element !== 'object') return fail('INVALID_PAYLOAD', 'Falta element', 'payload.element');
      elements = { ...state.elements, [elementId]: { ...payload.element, id: elementId, createdBy: meta.author.userId, version } };
      break;
    case 'update':
    case 'move': {
      if (!current) return fail('ELEMENT_NOT_FOUND', 'El elemento no existe', 'elementId');
      if (type === 'move' && current.type === 'connector') return fail('INVALID_TARGET', 'Un conector no se mueve', 'elementId');
      const changes = type === 'update' ? payload.changes : { x: payload.x, y: payload.y };
      if (!changes || typeof changes !== 'object' || Object.keys(changes).length === 0) {
        return fail('INVALID_PAYLOAD', 'Cambios vacíos', 'payload');
      }
      elements = { ...state.elements, [elementId]: { ...current, ...changes, version } };
      break;
    }
    case 'delete':
      if (!current) return fail('ELEMENT_NOT_FOUND', 'El elemento no existe', 'elementId');
      removedIds = [elementId, ...(current.type === 'connector' ? [] : connectorsOf(state.elements, elementId))];
      elements = withoutKeys(state.elements, removedIds);
      break;
    default:
      return fail('UNKNOWN_OPERATION', 'Tipo de operación desconocido', 'type');
  }

  const entry = {
    version, opId: operation.opId, type, elementId,
    ...(removedIds && { removedIds }),
    author: meta.author, timestamp: meta.timestamp,
  };
  return { ok: true, state: { version, elements, history: [...state.history, entry].slice(-MAX_HISTORY) } };
};

export const processOperation = (state, registry, operation, meta) => {
  if (operation.opId in registry.versions) {
    return registry.signatures[operation.opId] === operationSignature(operation)
      ? fail('DUPLICATE_OP', 'La operación ya fue procesada')
      : fail('OPID_REUSED', 'El opId ya se usó con otro contenido');
  }
  const applied = applyOperationStub(state, operation, meta);
  if (!applied.ok) return applied;
  return { ok: true, state: applied.state, registry: registerOp(registry, operation, applied.state.version) };
};
