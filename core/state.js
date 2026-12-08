// core/state.js
// Estado de una sala y consultas puras sobre él.
// Ninguna función muta sus argumentos ni consulta el reloj, la red o el DOM.

export const MAX_HISTORY = 100;

// Estado inicial de una sala (contrato §2)
export const createInitialState = () => ({ version: 0, elements: {}, history: [] });

// Usa hasOwn para no encontrar propiedades heredadas de Object.prototype (p. ej. "constructor")
export const getElement = (state, id) =>
  (Object.hasOwn(state.elements, id) ? state.elements[id] : undefined);

// Elementos ordenados por id: el orden no depende del orden de inserción
export const listElements = (state) =>
  Object.keys(state.elements).sort().map((id) => state.elements[id]);

// Conectores que tocan el elemento, ordenados por id (base de la cascada, contrato §9)
export const getConnectorsOf = (state, id) =>
  listElements(state).filter((e) => e.type === 'connector' && (e.fromId === id || e.toId === id));

// Nuevo mapa de elementos sin las claves indicadas; el original no cambia
export const withoutElements = (elements, ids) =>
  Object.fromEntries(Object.entries(elements).filter(([id]) => !ids.includes(id)));

// Nueva lista de historial con la entrada añadida, limitada a MAX_HISTORY
export const appendHistory = (history, entry) => [...history, entry].slice(-MAX_HISTORY);
