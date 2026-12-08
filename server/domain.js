// server/domain.js
// Adaptador entre el servidor y el núcleo funcional (core/).
//
// El servidor importa SIEMPRE desde aquí, nunca desde core/ directamente,
// para que cualquier cambio en el dominio sea de un solo archivo.
//
// Solo se reexportan las funciones que consumen events.js, rooms.js y index.js.

export { createInitialState } from '../core/state.js';
export { createRegistry, processOperation, reconcileOps } from '../core/conflicts.js';
