// client/js/main.js
// Punto de entrada. Une la interfaz, la comunicación, la sincronización y el lienzo.
// Regla central: el estado del lienzo solo cambia con joined, op:accepted y state.
// Las operaciones enviadas se muestran como pendientes; nunca se pintan como hechas.

import { getElement } from '/core/state.js';
import {
  createSync,
  onJoined as syncJoined,
  onAccepted as syncAccepted,
  onRejected as syncRejected,
  onState as syncState,
  markUnconfirmed,
  addPending,
  checkBeforeSend,
} from './sync.js';
import {
  createSocketClient, readStoredSession, wsUrl,
} from './socket.js';
import { createOp, updateOp, moveOp, deleteOp, newElementId, newRequestId, buildShape } from './operations.js';
import { createCanvas } from './canvas.js';
import { buildStroke } from './drawing.js';
import { createPresence } from './presence.js';
import { createUi, messageFor } from './ui.js';
import {
  applyTypingMessage, pruneTypers, keepTypers, typingByNote, createTypingEmitter,
} from './typing.js';

const RESYNC_TIMEOUT_MS = 5000;
const MAX_RESYNC_ATTEMPTS = 3;   // contrato v3.2, sección 12.1
const SWEEP_MS = 1000;

const ui = createUi(document);
const presence = createPresence({
  list: document.getElementById('users'),
  cursorLayer: document.querySelector('#world .cursors'),
});

let sync = createSync();
let myUserId = null;
let users = [];
const cursors = new Map();   // userId → { x, y }
const previews = new Map();  // elementId → { x, y, opId }: posición temporal de un movimiento pendiente
let selectedId = null;
let tool = 'select';
let resync = null;           // { requestId, attempt, timer }
// Escritura temporal de los demás: userId → { noteId, text, name, color, at }. Nunca entra en el estado del lienzo.
let typers = new Map();

const storage = (() => {
  try { return window.sessionStorage; } catch { return null; }
})();

// ---------- sincronización de operaciones ----------

// Envía una operación si pasa la validación local (mismo core que el servidor) y hay conexión.
// Solo entonces queda pendiente. No modifica el estado del lienzo.
const submit = (op) => {
  const check = checkBeforeSend(sync, op);
  if (!check.ok) {
    ui.toast(messageFor(check.error), 'error');
    return false;
  }
  if (!client.sendOp(op)) {
    ui.toast('Sin conexión: la operación no se envió.', 'error');
    return false;
  }
  sync = addPending(sync, op, Date.now());
  return true;
};

const dropPreviewsFor = (opId) => {
  for (const [id, p] of previews) if (p.opId === opId) previews.delete(id);
};

const sendResyncAttempt = (attempt) => {
  const requestId = newRequestId();
  client.sendResync(requestId, sync.pending.map((p) => p.opId));
  const timer = setTimeout(() => {
    if (!resync || resync.requestId !== requestId) return;
    retryOrGiveUp(attempt);
  }, RESYNC_TIMEOUT_MS);
  resync = { requestId, attempt, timer };
};

// Un intento de resync ya no tiene respuesta vigente: se reintenta hasta el límite
const retryOrGiveUp = (attempt) => {
  if (resync) clearTimeout(resync.timer);
  resync = null;
  if (attempt < MAX_RESYNC_ATTEMPTS && client.joined && sync.pending.length > 0) {
    sendResyncAttempt(attempt + 1);
  } else if (sync.pending.length > 0) {
    ui.toast(`No se pudo reconciliar: ${sync.pending.length} operación(es) sin confirmar.`, 'warn');
  }
  render();
};

// Pide resync solo si hay pendientes y no hay uno en curso. Nunca reenvía operaciones.
const requestResync = () => {
  if (resync || !client.joined || sync.pending.length === 0) return;
  sendResyncAttempt(1);
};

// ---------- intenciones de la interfaz ----------

const createElement = ({ tool: kind, x, y, color }) => {
  if (!client.joined) return ui.toast('No estás conectado: no se puede crear el elemento.', 'error');
  const element = buildShape(kind, x, y, color);
  const id = newElementId();
  const op = createOp(id, element, sync.state.version);
  if (submit(op)) selectedId = id;
  render();
};

// Un trazo del lápiz se guarda como un único elemento con todos sus puntos (una sola operación)
const drawStroke = ({ points, color, strokeWidth }) => {
  if (!client.joined) return ui.toast('No estás conectado: no se puede guardar el trazo.', 'error');
  const built = buildStroke({ points, color, strokeWidth });
  if (!built.ok) return ui.toast(built.message, 'error');
  submit(createOp(newElementId(), built.element, sync.state.version));
  render();
};

const moveElement = ({ id, x, y }) => {
  if (!getElement(sync.state, id)) return;
  const op = moveOp(id, x, y, sync.state.version);
  if (submit(op)) previews.set(id, { x, y, opId: op.opId });
  render();
};

const updateSelected = (changes) => {
  if (!selectedId || !client.joined) return;
  submit(updateOp(selectedId, changes, sync.state.version));
  render();
};

const deleteSelected = () => {
  if (!selectedId || !client.joined) return;
  if (submit(deleteOp(selectedId, sync.state.version))) selectedId = null;
  render();
};

const onIntent = (intent) => {
  switch (intent.type) {
    case 'create': return createElement(intent);
    case 'select': selectedId = intent.id; return render();
    case 'move': return moveElement(intent);
    case 'draw': return drawStroke(intent);
    case 'cursor': client.sendCursor(intent.x, intent.y); return undefined;
    default: return undefined;
  }
};

// ---------- respuestas del servidor ----------

const syncSummary = () => {
  if (sync.pending.length === 0) return { text: 'Sincronizado', kind: 'ok' };
  if (sync.pending.some((p) => p.unconfirmed)) {
    return { text: `${sync.pending.length} sin confirmar`, kind: 'error' };
  }
  return { text: `Esperando confirmación (${sync.pending.length})`, kind: 'warn' };
};

function render() {
  if (selectedId && !getElement(sync.state, selectedId)) selectedId = null;
  // Si cambió la nota seleccionada, la escritura abierta en la anterior termina
  if (typing.activeNoteId !== null && typing.activeNoteId !== selectedId) typing.stop();
  typers = pruneTypers(typers, Date.now()).typers;
  // Una posición temporal solo vive mientras su operación siga pendiente y sin marcar como no confirmada.
  // Si fue rechazada, no aplicada o agotó el tiempo, el elemento vuelve a su posición confirmada.
  const live = new Set(sync.pending.filter((p) => !p.unconfirmed).map((p) => p.opId));
  for (const [id, p] of previews) {
    if (!getElement(sync.state, id) || !live.has(p.opId)) previews.delete(id);
  }
  canvas.render({
    state: sync.state,
    previews,
    selectedId,
    pendingIds: new Set(sync.pending.map((p) => p.elementId)),
    unconfirmedIds: new Set(sync.pending.filter((p) => p.unconfirmed).map((p) => p.elementId)),
    // Trazos aún no confirmados por el servidor: se pintan como pendientes en la capa de elementos
    pendingCreates: sync.pending
      .filter((p) => p.type === 'create' && p.payload?.element?.type === 'stroke')
      .map((p) => ({ id: p.elementId, element: p.payload.element, unconfirmed: !!p.unconfirmed })),
    typing: typingByNote(typers, myUserId),
    canEdit: client.joined,
  });
  presence.renderCursors(cursors, users, myUserId);
  ui.renderSelection(selectedId ? getElement(sync.state, selectedId) : null, client.joined);
  ui.setTool(tool);
  const s = syncSummary();
  ui.setSync(s.text, s.kind);
}

const onStatus = (status, info) => {
  // Sin conexión no hay escritura que enviar: el servidor ya retiró la nuestra al cerrarse la conexión
  if (status === 'connecting' || status === 'reconnecting') typing.reset();
  if (status === 'connecting') ui.setConnection('Conectando…', 'warn');
  else if (status === 'reconnecting') ui.setConnection(`Reconectando en ${Math.round(info.delayMs / 1000)} s`, 'warn');
  else if (status === 'room_full') {
    ui.setConnection(`Sala llena (reintento ${info.tries} de ${info.max})`, 'warn');
  }
};

// Se agotaron los reintentos automáticos por sala llena: el usuario decide cuándo volver a intentar
const onRoomFull = (code, message) => {
  ui.setStartBusy(false);
  ui.showStart();
  ui.setConnection('Sala llena', 'error');
  ui.setStartMessage(`${messageFor({ code, message })} Cuando alguien salga, pulsa «Reintentar».`);
  ui.showRetry();
};

const onJoined = (msg, { identityReset }) => {
  if (resync) { clearTimeout(resync.timer); resync = null; }
  myUserId = msg.userId;
  users = msg.users;
  cursors.clear();
  typers = new Map();   // la escritura temporal anterior no sobrevive a una entrada nueva
  typing.reset();
  sync = syncJoined(sync, msg);
  presence.renderUsers(users, myUserId);
  ui.setRoom(msg.room);
  ui.setConnection('Conectado', 'ok');
  ui.setStartBusy(false);
  ui.setStartMessage('');
  ui.showApp();
  if (identityReset) ui.toast('Tu sesión expiró: entrarás como usuario nuevo.', 'warn');
  render();
  // Sección 9.4, paso 7: si quedan pendientes, se reconcilian; no se reenvían
  if (sync.pending.length > 0) requestResync();
};

const onAcceptedMsg = (operation) => {
  const result = syncAccepted(sync, operation);
  sync = result.sync;
  dropPreviewsFor(operation.opId);
  // Si no se puede aplicar con seguridad (hueco o fallo), se pide el estado completo
  if (result.action === 'resync') requestResync();
  render();
};

const onRejectedMsg = (opId, error) => {
  sync = syncRejected(sync, opId);
  dropPreviewsFor(opId);
  ui.toast(messageFor(error), 'error');
  render();
};

const onStateMsg = (msg) => {
  if (!resync || msg.requestId !== resync.requestId) return;
  const attempt = resync.attempt;
  const result = syncState(sync, msg);
  if (result.action === 'retry') return retryOrGiveUp(attempt);

  clearTimeout(resync.timer);
  resync = null;
  sync = result.sync;
  for (const r of result.resolutions) {
    dropPreviewsFor(r.opId);
    if (r.outcome === 'not_applied') ui.toast('Una operación pendiente no se aplicó.', 'warn');
    if (r.outcome === 'unverifiable') ui.toast('No se pudo confirmar una operación pendiente.', 'warn');
  }
  render();
};

const onPresence = (list) => {
  users = list;
  const ids = new Set(list.map((u) => u.userId));
  for (const id of [...cursors.keys()]) if (!ids.has(id)) cursors.delete(id);
  typers = keepTypers(typers, ids);  // quien salió de la sala deja de escribir
  presence.renderUsers(users, myUserId);
  render();
};

const onCursor = (msg) => {
  cursors.set(msg.userId, { x: msg.x, y: msg.y });
  presence.renderCursors(cursors, users, myUserId);
};

// Escritura temporal de otro participante: solo cambia el indicador, nunca el estado del lienzo
const onTyping = (msg) => {
  typers = applyTypingMessage(typers, msg, Date.now());
  render();
};

const onError = (error) => ui.toast(messageFor(error), 'error');

// Cierre definitivo (salida, sesión reemplazada, sala inexistente, error de join)
const onFatal = (code, message) => {
  if (resync) { clearTimeout(resync.timer); resync = null; }
  const unconfirmed = sync.pending.length;
  // Sección 5.5: pendientes de una sala que ya no existe se descartan de la vista.
  // No se muestran como aplicadas: el servidor pudo haberlas aplicado, pero no se pudo verificar.
  sync = createSync();
  previews.clear();
  cursors.clear();
  typers = new Map();
  typing.reset();
  users = [];
  selectedId = null;
  ui.setStartBusy(false);
  ui.showStart();
  ui.setConnection('Desconectado', 'error');
  const extra = unconfirmed > 0
    ? ` ${unconfirmed} operación(es) sin confirmar no se pudieron verificar y se descartaron de esta vista; el servidor pudo haberlas aplicado.`
    : '';
  ui.setStartMessage(`${messageFor({ code, message })}${extra}`);
};

// ---------- conexión y arranque ----------

const client = createSocketClient({
  url: wsUrl(location),
  storage,
  callbacks: {
    onStatus,
    onJoined,
    onAccepted: onAcceptedMsg,
    onRejected: onRejectedMsg,
    onState: onStateMsg,
    onPresence,
    onCursor,
    onTyping,
    onError,
    onRoomFull,
    onFatal,
  },
});

const canvas = createCanvas({
  viewport: document.getElementById('viewport'),
  world: document.getElementById('world'),
  onIntent,
  getTool: () => tool,
  getColor: () => ui.colorValue(),
  getStrokeWidth: () => ui.strokeWidthValue(),
});

// Emisor de escritura: envía eventos temporales (agrupados), nunca operaciones
const typing = createTypingEmitter({
  send: ({ noteId, text }) => client.sendTyping(noteId, text),
});

ui.bindStart({
  onCreate: () => {
    const user = ui.readStart().user;
    if (!user) return ui.setStartMessage(messageFor({ code: 'INVALID_USERNAME' }));
    ui.setStartBusy(true);
    ui.setStartMessage('Creando sala…');
    client.start({ create: true, user });
  },
  onJoin: () => {
    const { user, room } = ui.readStart();
    if (!user) return ui.setStartMessage(messageFor({ code: 'INVALID_USERNAME' }));
    if (!room) return ui.setStartMessage(messageFor({ code: 'INVALID_ROOM_CODE' }));
    ui.setStartBusy(true);
    ui.setStartMessage('Entrando a la sala…');
    client.start({ create: false, user, room });
  },
  onRetry: () => {
    // Reintento manual: solo reanuda la última entrada que quedó con sala llena
    if (!client.retryRoomFull()) return;
    ui.setStartBusy(true);
    ui.setStartMessage('Reintentando entrar a la sala…');
  },
});

ui.bindTools((t) => { tool = t; render(); });
ui.bindColor((c) => {
  const el = selectedId ? getElement(sync.state, selectedId) : null;
  if (el && el.color !== c) updateSelected({ color: c });
});
ui.bindProperties({
  onSize: (width, height) => {
    const el = selectedId ? getElement(sync.state, selectedId) : null;
    if (!el || !Number.isInteger(width) || !Number.isInteger(height)) return;
    if (el.width !== width || el.height !== height) updateSelected({ width, height });
  },
  onText: (text) => {
    const el = selectedId ? getElement(sync.state, selectedId) : null;
    if (el && (el.text ?? '') !== text) updateSelected({ text });
  },
  onDelete: deleteSelected,
});
// Escritura en tiempo real del borrador de la nota seleccionada (temporal; «Guardar» sigue siendo el único guardado)
ui.bindTyping({
  onInput: (text) => {
    const el = selectedId ? getElement(sync.state, selectedId) : null;
    if (el && client.joined) typing.update(el.id, text);
  },
  onBlur: () => typing.stop(),
});
ui.bindRoomActions({
  onCopy: () => {
    const code = document.getElementById('room-code').textContent;
    navigator.clipboard?.writeText(code).then(
      () => ui.toast('Código copiado.'),
      () => ui.toast('No se pudo copiar el código.', 'warn'),
    );
  },
  onLeave: () => {
    // Las operaciones sin confirmar se descartan de la vista: avisar antes de salir
    if (sync.pending.length > 0) {
      ui.toast(`Saliste con ${sync.pending.length} operación(es) sin confirmar; no se garantiza que se hayan aplicado.`, 'warn');
    }
    client.stop();
    sync = createSync();
    previews.clear();
    cursors.clear();
    typers = new Map();
    typing.reset();
    users = [];
    selectedId = null;
    myUserId = null;
    if (resync) { clearTimeout(resync.timer); resync = null; }
    ui.setConnection('Desconectado', 'error');
    ui.setStartMessage('');
    ui.setStartBusy(false);
    ui.showStart();
  },
});
ui.bindKeys({
  onDelete: deleteSelected,
  onEscape: () => { tool = 'select'; render(); },
});

// Marca como sin confirmar las operaciones que superan el tiempo límite (sección 12.1)
setInterval(() => {
  const r = markUnconfirmed(sync, Date.now());
  if (!r.changed) return;
  sync = r.sync;
  requestResync();
  render();
}, SWEEP_MS);

// Retira los indicadores de quien dejó de actualizar su escritura (caducidad, sin esperar otro evento)
setInterval(() => {
  const r = pruneTypers(typers, Date.now());
  if (!r.changed) return;
  typers = r.typers;
  render();
}, SWEEP_MS);

// Arranque: si hay una sesión guardada en esta pestaña, se intenta recuperar
const stored = readStoredSession(storage);
ui.showStart();
if (stored?.room && stored?.user) {
  ui.setStartValues({ user: stored.user, room: stored.room });
  ui.setStartBusy(true);
  ui.setStartMessage('Recuperando la sesión…');
  client.start({ create: false, user: stored.user, room: stored.room, token: stored.token || undefined });
}
render();