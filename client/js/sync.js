// client/js/sync.js
// Adaptador de sincronización del cliente, construido sobre las funciones existentes del core
// (processOperation, validateOperation, createRegistry, createInitialState).
// Funciones puras: cada una devuelve un objeto nuevo y no muta sus argumentos.
// Sin actualizaciones optimistas: el estado solo cambia con joined, op:accepted y state.

import { createInitialState } from '/core/state.js';
import { createRegistry, processOperation } from '/core/conflicts.js';
import { validateOperation } from '/core/operations.js';

// Tiempo límite para que llegue op:accepted u op:rejected (contrato v3.2, sección 12.1)
export const CONFIRM_TIMEOUT_MS = 5000;
// Operaciones sin resolver como máximo (contrato v3.2, sección 12.1)
export const MAX_PENDING = 200;

export const createSync = () => ({
  state: createInitialState(),
  registry: createRegistry(),
  pending: [], // { opId, type, elementId, payload, baseVersion, sentAt, unconfirmed }
});

const envelope = ({ opId, type, elementId, payload, baseVersion }) =>
  ({ opId, type, elementId, payload, baseVersion });

const withoutPending = (pending, opId) => pending.filter((p) => p.opId !== opId);

// Valida la operación con el mismo core que usa el servidor. No cambia nada.
export const checkBeforeSend = (sync, operation) =>
  (sync.pending.length >= MAX_PENDING
    ? { ok: false, error: { code: 'TOO_MANY_PENDING', message: 'Hay demasiadas operaciones sin confirmar' } }
    : validateOperation(sync.state, envelope(operation)));

// Registra una operación enviada y todavía sin confirmar
export const addPending = (sync, operation, sentAt) => ({
  ...sync,
  pending: [...sync.pending, { ...envelope(operation), sentAt, unconfirmed: false }],
});

// joined: el snapshot del servidor sustituye al estado; el registro se vacía (sección 9.4)
export const onJoined = (sync, msg) => ({
  ...sync,
  state: msg.state,
  registry: createRegistry(),
});

// op:accepted. Devuelve { sync, action, reason? }:
//   applied: se aplicó con processOperation (que valida y registra)
//   ignored: la versión ya estaba reflejada en el estado (no se aplica dos veces)
//   resync:  no se puede aplicar con seguridad; el llamador pide resincronización
export const onAccepted = (sync, operation) => {
  const pending = withoutPending(sync.pending, operation.opId);
  const current = sync.state.version;

  if (operation.version <= current) return { sync: { ...sync, pending }, action: 'ignored' };
  if (operation.version !== current + 1) {
    return { sync: { ...sync, pending }, action: 'resync', reason: 'VERSION_GAP' };
  }

  const result = processOperation(sync.state, sync.registry, envelope(operation), {
    author: operation.author,
    timestamp: operation.timestamp,
  });
  if (!result.ok) return { sync: { ...sync, pending }, action: 'resync', reason: 'APPLY_FAILED' };
  if (result.state.version !== operation.version) {
    return { sync: { ...sync, pending }, action: 'resync', reason: 'VERSION_MISMATCH' };
  }
  return {
    sync: { state: result.state, registry: result.registry, pending },
    action: 'applied',
  };
};

// op:rejected: la operación deja de estar pendiente; el estado no cambia
export const onRejected = (sync, opId) => ({ ...sync, pending: withoutPending(sync.pending, opId) });

// Interpretación de not_accepted (contrato v3.2, sección 9.3)
export const classifyNotAccepted = (baseVersion, registryFloor) =>
  (baseVersion + 1 >= registryFloor ? 'not_applied' : 'unverifiable');

// state: reemplaza estado y registro y resuelve las pendientes de `results` (sección 12.2).
// Si una confirmación apunta a una versión mayor que el estado recibido, devuelve 'retry'
// y no cambia nada.
export const onState = (sync, msg) => {
  const resolutions = [];
  for (const r of msg.results) {
    const pendingOp = sync.pending.find((p) => p.opId === r.opId);
    if (!pendingOp) continue;
    if (r.status === 'accepted') {
      if (r.version > msg.state.version) return { sync, action: 'retry', resolutions: [] };
      resolutions.push({ opId: r.opId, elementId: pendingOp.elementId, outcome: 'confirmed' });
    } else {
      resolutions.push({
        opId: r.opId,
        elementId: pendingOp.elementId,
        outcome: classifyNotAccepted(pendingOp.baseVersion, msg.registryFloor),
      });
    }
  }
  const done = new Set(resolutions.map((r) => r.opId));
  return {
    action: 'applied',
    sync: {
      state: msg.state,
      registry: createRegistry(),
      pending: sync.pending.filter((p) => !done.has(p.opId)),
    },
    resolutions,
  };
};

// Marca como sin confirmar las operaciones que superan el tiempo límite. No las reenvía.
export const markUnconfirmed = (sync, now) => {
  let changed = false;
  const pending = sync.pending.map((p) => {
    if (!p.unconfirmed && now - p.sentAt >= CONFIRM_TIMEOUT_MS) {
      changed = true;
      return { ...p, unconfirmed: true };
    }
    return p;
  });
  return { sync: { ...sync, pending }, changed };
};
