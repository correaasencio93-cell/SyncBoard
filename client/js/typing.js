// client/js/typing.js
// Indicadores de escritura en tiempo real. Son eventos TEMPORALES:
//  - nunca son operaciones, no pasan por sync.js ni cambian el estado del lienzo;
//  - el texto definitivo sigue guardándose solo con «Guardar» (operación update);
//  - no se persisten: viven en memoria y desaparecen con la conexión.
//
// Estado de los demás: Map userId → { noteId, text, name, color, at }.
// Emisor local: agrupa la escritura y envía el fin de escritura tras una pausa.
// El reloj y los temporizadores se inyectan, así que las pruebas no esperan.

export const TYPING_TTL_MS = 5_000;          // igual que el servidor: sin noticias, el indicador se retira
export const TYPING_SEND_INTERVAL_MS = 120;  // como mucho un envío cada 120 ms (último texto siempre enviado)
export const TYPING_IDLE_MS = 2_000;         // pausa que se considera «dejó de escribir»

// Aplica un mensaje `typing` del servidor. Devuelve un Map nuevo (no muta el anterior).
export const applyTypingMessage = (typers, msg, now) => {
  if (typeof msg.userId !== 'string') return typers;
  const next = new Map(typers);
  if (msg.noteId === null || msg.noteId === undefined) {
    next.delete(msg.userId);
    return next;
  }
  next.set(msg.userId, {
    noteId: msg.noteId,
    text: typeof msg.text === 'string' ? msg.text : '',
    name: typeof msg.name === 'string' ? msg.name : '',
    color: typeof msg.color === 'string' ? msg.color : '#8892A6',
    at: now,
  });
  return next;
};

// Retira los indicadores que no se han actualizado dentro del tiempo límite
export const pruneTypers = (typers, now, ttlMs = TYPING_TTL_MS) => {
  const next = new Map();
  for (const [userId, t] of typers) {
    if (now - t.at < ttlMs) next.set(userId, t);
  }
  return { typers: next, changed: next.size !== typers.size };
};

// Conserva solo a los participantes que siguen en la sala (presencia)
export const keepTypers = (typers, userIds) => {
  const next = new Map();
  for (const [userId, t] of typers) if (userIds.has(userId)) next.set(userId, t);
  return next;
};

// Escritura de otros participantes agrupada por nota: Map noteId → [{ userId, name, color, text }]
export const typingByNote = (typers, selfId) => {
  const groups = new Map();
  for (const [userId, t] of typers) {
    if (userId === selfId) continue;
    const list = groups.get(t.noteId) ?? [];
    list.push({ userId, name: t.name, color: t.color, text: t.text });
    groups.set(t.noteId, list);
  }
  return groups;
};

// Emisor local. `send` recibe { noteId, text } o { noteId: null }.
export const createTypingEmitter = ({
  send,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  intervalMs = TYPING_SEND_INTERVAL_MS,
  idleMs = TYPING_IDLE_MS,
}) => {
  let activeNote = null;  // nota con escritura abierta (se envió al menos un evento sin fin)
  let sentText = null;    // último texto enviado para activeNote
  let wanted = null;      // { noteId, text } pendiente de enviar (el último gana)
  let lastSentAt = -Infinity;
  let sendTimer = null;
  let idleTimer = null;

  const cancel = (id) => { if (id !== null) clearTimer(id); return null; };

  const flush = () => {
    sendTimer = null;
    if (!wanted) return;
    const { noteId, text } = wanted;
    wanted = null;
    sentText = text;
    lastSentAt = now();
    send({ noteId, text });
  };

  // Cierra la escritura abierta, si la hay, enviando el fin de escritura
  const closeActive = () => {
    sendTimer = cancel(sendTimer);
    wanted = null;
    if (activeNote !== null) {
      activeNote = null;
      sentText = null;
      send({ noteId: null });
    }
  };

  const api = {
    // Llamar en cada cambio del texto de la nota seleccionada
    update(noteId, text) {
      if (noteId === null || noteId === undefined) return api.stop();
      if (activeNote !== null && activeNote !== noteId) closeActive();
      activeNote = noteId;
      idleTimer = cancel(idleTimer);
      idleTimer = setTimer(() => api.stop(), idleMs);
      if (noteId === activeNote && text === sentText && wanted === null) return undefined;

      wanted = { noteId, text };
      if (sendTimer === null) {
        const wait = Math.max(0, lastSentAt + intervalMs - now());
        if (wait === 0) flush();
        else sendTimer = setTimer(flush, wait);
      }
      return undefined;
    },

    // Fin de escritura explícito (salir de la nota, pausa, guardar)
    stop() {
      idleTimer = cancel(idleTimer);
      closeActive();
    },

    // Desconexión o salida de la sala: se limpia todo sin enviar nada (el servidor ya retira el indicador)
    reset() {
      idleTimer = cancel(idleTimer);
      sendTimer = cancel(sendTimer);
      wanted = null;
      activeNote = null;
      sentText = null;
      lastSentAt = -Infinity;
    },

    get activeNoteId() { return activeNote; },
  };
  return api;
};
