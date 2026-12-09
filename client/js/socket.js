// client/js/socket.js
// Comunicación con el servidor: conexión /ws, protocolo de join, reintentos y despacho de mensajes.
// No conoce el estado del lienzo: entrega los mensajes a main.js mediante callbacks.
// Protocolo según contrato v3.2, secciones 5, 9.5 y 9.6.

export const RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 10000]);
// ROOM_FULL: reintentos automáticos limitados (1 s, 2 s, 4 s). Después, el usuario decide.
export const MAX_ROOM_FULL_RETRIES = 3;
export const SESSION_KEY = 'syncboard.session';

const OPEN = 1; // WebSocket.OPEN

export const wsUrl = (location) =>
  `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;

// sessionStorage puede no estar disponible (modo privado, cookies bloqueadas): todo es opcional
export const readStoredSession = (storage) => {
  try {
    const raw = storage?.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

export const writeStoredSession = (storage, data) => {
  try {
    storage?.setItem(SESSION_KEY, JSON.stringify(data));
  } catch {
    // Sin almacenamiento, la reconexión se hace sin recuperar la sesión
  }
};

export const clearStoredSession = (storage) => {
  try {
    storage?.removeItem(SESSION_KEY);
  } catch {
    // nada que hacer
  }
};

// intent: { create, user, room?, token? }
// callbacks: onStatus, onJoined, onAccepted, onRejected, onState, onPresence, onCursor, onError,
//            onRoomFull, onFatal
export const createSocketClient = ({
  url,
  storage = null,
  callbacks,
  WebSocketImpl = globalThis.WebSocket,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (id) => clearTimeout(id),
}) => {
  let intent = null;
  let socket = null;
  let joined = false;
  let stopped = true;
  let attempt = 0;
  let timer = null;
  let identityReset = false;
  let roomFullTries = 0;      // reintentos automáticos usados por ROOM_FULL
  let roomFullPending = false; // true cuando se agotaron y el usuario puede reintentar a mano

  const isOpen = () => socket !== null && socket.readyState === OPEN;

  const send = (msg) => {
    if (!isOpen()) return false;
    socket.send(JSON.stringify(msg));
    return true;
  };

  const joinMessage = () => (intent.create
    ? { type: 'join', user: intent.user, create: true }
    : {
      type: 'join',
      user: intent.user,
      create: false,
      room: intent.room,
      ...(intent.token ? { sessionToken: intent.token } : {}),
    });

  // Cierra el socket actual sin disparar la lógica de reconexión
  const detachSocket = () => {
    const ws = socket;
    socket = null;
    joined = false;
    return ws;
  };

  const fatal = (code, message) => {
    stopped = true;
    roomFullPending = false;
    cancel(timer);
    timer = null;
    const ws = detachSocket();
    clearStoredSession(storage);
    try { ws?.close(1000, code); } catch { /* ya cerrado */ }
    callbacks.onFatal(code, message);
  };

  const scheduleRetry = () => {
    const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    attempt += 1;
    callbacks.onStatus('reconnecting', { delayMs: delay });
    timer = schedule(connect, delay);
  };

  const onClosed = (code) => {
    if (stopped) return;
    if (code === 4001) return fatal('SESSION_REPLACED', 'La sesión se abrió en otra pestaña o dispositivo.');
    if (code === 1009) return fatal('MESSAGE_TOO_LARGE', 'Se envió un mensaje demasiado grande.');
    // 4000 (JOIN_TIMEOUT), 1001 (SERVER_SHUTDOWN), 1006 y demás: reconexión recuperable
    scheduleRetry();
  };

  const onErrorMsg = (error) => {
    if (!joined) {
      if (error.code === 'INVALID_SESSION') {
        // Sección 9.5: entrar sin token en la misma conexión (dentro de la ventana de 10 s)
        intent = { ...intent, token: undefined };
        identityReset = true;
        writeStoredSession(storage, { room: intent.room, user: intent.user, token: null });
        return send(joinMessage());
      }
      if (error.code === 'ROOM_FULL') {
        // Sección 9.5: se reintenta en un socket nuevo (sección 9.6), con un límite
        const ws = detachSocket();
        try { ws?.close(1000, 'ROOM_FULL'); } catch { /* ya cerrado */ }
        if (roomFullTries < MAX_ROOM_FULL_RETRIES) {
          const delay = RETRY_DELAYS_MS[roomFullTries];
          roomFullTries += 1;
          callbacks.onStatus('room_full', { delayMs: delay, tries: roomFullTries, max: MAX_ROOM_FULL_RETRIES });
          timer = schedule(connect, delay);
          return undefined;
        }
        // Se agotaron los reintentos automáticos: no se vuelve a conectar sin acción del usuario
        stopped = true;
        roomFullPending = true;
        cancel(timer);
        timer = null;
        clearStoredSession(storage);
        return callbacks.onRoomFull(error.code, error.message);
      }
      if (error.code === 'ROOM_NOT_FOUND') return fatal('ROOM_NOT_FOUND', error.message);
      return fatal(error.code, error.message);
    }
    callbacks.onError(error);
  };

  const onJoinedMsg = (msg) => {
    attempt = 0;
    roomFullTries = 0;
    joined = true;
    intent = { ...intent, create: false, room: msg.room, token: msg.sessionToken };
    writeStoredSession(storage, { room: msg.room, user: intent.user, token: msg.sessionToken });
    const reset = identityReset;
    identityReset = false;
    callbacks.onJoined(msg, { identityReset: reset });
  };

  const dispatch = (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'joined': return onJoinedMsg(msg);
      case 'op:accepted': return callbacks.onAccepted(msg.operation);
      case 'op:rejected': return callbacks.onRejected(msg.opId, msg.error);
      case 'state': return callbacks.onState(msg);
      case 'presence': return callbacks.onPresence(msg.users);
      case 'cursor': return callbacks.onCursor(msg);
      // Escritura temporal: los clientes anteriores no lo conocen y lo ignoran (default)
      case 'typing': return callbacks.onTyping?.(msg);
      case 'error': return onErrorMsg(msg.error);
      default: return;
    }
  };

  function connect() {
    timer = null;
    if (stopped) return;
    const ws = new WebSocketImpl(url);
    socket = ws;
    callbacks.onStatus('connecting');
    ws.onopen = () => { if (ws === socket) send(joinMessage()); };
    ws.onmessage = (event) => { if (ws === socket) dispatch(event.data); };
    ws.onclose = (event) => {
      if (ws !== socket) return;
      socket = null;
      joined = false;
      onClosed(event.code);
    };
    ws.onerror = () => { /* el cierre siempre llega por onclose */ };
  }

  return {
    start(newIntent) {
      const old = detachSocket();
      try { old?.close(1000, 'RESTART'); } catch { /* ya cerrado */ }
      intent = { ...newIntent };
      stopped = false;
      attempt = 0;
      roomFullTries = 0;
      roomFullPending = false;
      identityReset = false;
      cancel(timer);
      timer = null;
      connect();
    },

    // Reintento manual tras agotar los automáticos de ROOM_FULL. Cada clic es UN solo intento:
    // si la sala sigue llena, vuelve a mostrarse el botón sin reintentos automáticos.
    retryRoomFull() {
      if (!roomFullPending || !intent) return false;
      roomFullPending = false;
      stopped = false;
      roomFullTries = MAX_ROOM_FULL_RETRIES;
      attempt = 0;
      connect();
      return true;
    },

    // Salida voluntaria: no reconecta y borra la sesión guardada
    stop() {
      stopped = true;
      roomFullPending = false;
      cancel(timer);
      timer = null;
      const ws = detachSocket();
      try { ws?.close(1000, 'CLIENT_LEAVE'); } catch { /* ya cerrado */ }
      clearStoredSession(storage);
    },

    sendOp: (operation) => joined && send({ type: 'op', operation }),
    sendResync: (requestId, pendingOpIds) => joined && send({ type: 'resync', requestId, pendingOpIds }),
    sendCursor: (x, y) => joined && send({ type: 'cursor', x, y }),
    // { noteId, text } al escribir, o { noteId: null } al dejar de escribir
    sendTyping: (noteId, text) => joined && send(noteId === null
      ? { type: 'typing', noteId: null }
      : { type: 'typing', noteId, text }),
    get joined() { return joined; },
  };
};
