// server/rooms.js
// Salas, sesiones y presencia (contrato, secciones 4 y 8). Periferia imperativa:
// aquí viven los Map, los temporizadores y los sockets. Las operaciones del
// lienzo NO se procesan aquí: se envían al pipeline RxJS de la sala (events.js).

import { randomBytes, randomInt } from 'node:crypto';
import { errorMessage } from './protocol.js';
import { createRoomPipeline, createCursorStream, createTypingStream } from './events.js';

// Mensaje de escritura: al emisor no se le envía nada (ver exceptSocketId).
// noteId null = fin de escritura. El texto nunca se guarda: solo se retransmite.
const typingMessage = (session, noteId, text) => (noteId === null
  ? { type: 'typing', userId: session.userId, noteId: null }
  : { type: 'typing', userId: session.userId, name: session.name, color: session.color, noteId, text });

export const ROOM_LIMITS = Object.freeze({
  maxRooms: 50,
  maxUsersPerRoom: 10,               // identidades activas: conectadas + reanudables
  sessionRetentionMs: 5 * 60_000,    // 5 min tras la desconexión
  emptyRoomMs: 10 * 60_000,          // 10 min sin conexiones (≥ retención de sesión)
});

export const SESSION_REPLACED_CLOSE_CODE = 4001;

const ROOM_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const COLORS = Object.freeze([
  '#E4572E', '#2E86AB', '#76B041', '#F3A712', '#8E44AD',
  '#17BEBB', '#D7263D', '#3D5A80', '#FF8C42', '#5C946E',
]);

const generateRoomCode = () =>
  Array.from({ length: 6 }, () => ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]).join('');

// 18 bytes = 144 bits → 24 caracteres base64url
export const generateSessionToken = () => randomBytes(18).toString('base64url');

const generateUserId = () => `u-${randomBytes(4).toString('hex')}`;

// Primer color no usado por otra sesión de la sala
export const pickColor = (usedColors) =>
  COLORS.find((c) => !usedColors.includes(c)) ?? COLORS[usedColors.length % COLORS.length];

export const createRoomManager = ({
  domain,
  metrics,
  tracker,
  limits = ROOM_LIMITS,
  timers = { setTimeout, clearTimeout },
  now = Date.now,
  logger = console,
}) => {
  const rooms = new Map(); // código → sala

  // ---------- utilidades ----------

  const presenceList = (room) => [...room.sessions.values()]
    .filter((s) => s.conn !== null)
    .map(({ userId, name, color }) => ({ userId, name, color }));

  const sendToRoom = (room, message, exceptSocketId) => {
    for (const [socketId, conn] of room.members) {
      if (socketId !== exceptSocketId) conn.send(message);
    }
  };

  const broadcastPresence = (room) => sendToRoom(room, { type: 'presence', users: presenceList(room) });

  const uniqueRoomCode = () => {
    let code;
    do { code = generateRoomCode(); } while (rooms.has(code));
    return code;
  };

  const uniqueUserId = (room) => {
    const used = new Set([...room.sessions.values()].map((s) => s.userId));
    let id;
    do { id = generateUserId(); } while (used.has(id));
    return id;
  };

  // ---------- salas ----------

  const createRoom = () => {
    const code = uniqueRoomCode();
    const room = { code, sessions: new Map(), members: new Map(), emptyTimer: null, pipeline: null };
    room.pipeline = createRoomPipeline({
      roomCode: code,
      domain,
      metrics,
      tracker,
      now,
      logger,
      deliver: {
        toSocket: (socketId, message) => room.members.get(socketId)?.send(message),
        toRoom: (message) => sendToRoom(room, message),
      },
    });
    rooms.set(code, room);
    return room;
  };

  const destroyRoom = (room) => {
    timers.clearTimeout(room.emptyTimer);
    for (const session of room.sessions.values()) {
      timers.clearTimeout(session.expiryTimer);
      session.cursor?.dispose();
      session.cursor = null;
      session.typing?.stop();
      session.typing = null;
    }
    room.sessions.clear();
    room.members.clear();
    room.pipeline.destroy(); // complete del Subject y cancelación de los consumidores
    rooms.delete(room.code);
  };

  const scheduleEmptyRoomCheck = (room) => {
    timers.clearTimeout(room.emptyTimer);
    room.emptyTimer = timers.setTimeout(() => {
      if (room.members.size === 0) destroyRoom(room);
    }, limits.emptyRoomMs);
  };

  // ---------- sesiones ----------

  const createSession = (room, name) => {
    const session = {
      roomCode: room.code,
      userId: uniqueUserId(room),
      name,
      color: pickColor([...room.sessions.values()].map((s) => s.color)),
      sessionToken: generateSessionToken(),
      conn: null,
      cursor: null,
      typing: null,
      expiryTimer: null,
    };
    room.sessions.set(session.sessionToken, session);
    return session;
  };

  // Asocia una conexión a una sesión y la mete en la sala
  const attach = (conn, room, session, resumed) => {
    timers.clearTimeout(room.emptyTimer);
    room.emptyTimer = null;
    timers.clearTimeout(session.expiryTimer);
    session.expiryTimer = null;

    session.conn = conn;
    room.members.set(conn.id, conn);
    session.cursor = createCursorStream({
      metrics,
      tracker,
      onEmit: (x, y) => sendToRoom(room, { type: 'cursor', userId: session.userId, x, y }, conn.id),
    });
    session.typing = createTypingStream({
      tracker,
      onEmit: (noteId, text) => sendToRoom(room, typingMessage(session, noteId, text), conn.id),
    });
    conn.markJoined(session);

    // Todo en el mismo bloque síncrono: ninguna operación se cuela entre el
    // snapshot y el momento en que la conexión empieza a recibir op:accepted.
    room.pipeline.dispatch({
      kind: 'snapshot',
      socketId: conn.id,
      session: {
        userId: session.userId,
        sessionToken: session.sessionToken,
        resumed,
        users: presenceList(room),
      },
    });
    broadcastPresence(room);
  };

  // La sesión sigue viva, pero otra conexión la reanudó: se expulsa la anterior
  const replaceConnection = (room, session) => {
    const old = session.conn;
    room.members.delete(old.id);
    session.cursor?.dispose();
    session.cursor = null;
    // Su escritura termina con la conexión anterior: los demás ven el fin de escritura
    session.typing?.stop();
    session.typing = null;
    session.conn = null;
    old.session = null; // su evento close ya no afecta a la sesión
    old.send(errorMessage('SESSION_REPLACED', 'La sesión se reanudó desde otra conexión'));
    old.close(SESSION_REPLACED_CLOSE_CODE, 'SESSION_REPLACED');
  };

  // Datos de sala y sesión de una conexión que ya entró (o null si fue reemplazada)
  const contextOf = (conn) => {
    const session = conn.session;
    if (!session || session.conn !== conn) return null;
    const room = rooms.get(session.roomCode);
    return room ? { room, session } : null;
  };

  // ---------- handlers para websocket.js ----------

  const handlers = {
    join(conn, msg) {
      if (msg.create) {
        if (rooms.size >= limits.maxRooms) {
          return conn.send(errorMessage('SERVER_FULL', 'El servidor alcanzó el máximo de salas'));
        }
        const room = createRoom();
        return attach(conn, room, createSession(room, msg.user), false);
      }

      const room = rooms.get(msg.room);
      if (!room) return conn.send(errorMessage('ROOM_NOT_FOUND', 'La sala no existe', 'room'));

      if (msg.sessionToken !== undefined) {
        const session = room.sessions.get(msg.sessionToken);
        if (!session) {
          return conn.send(errorMessage('INVALID_SESSION', 'La sesión no existe o expiró', 'sessionToken'));
        }
        if (session.conn) replaceConnection(room, session);
        // Conserva userId, sessionToken, nombre y color de la sesión
        return attach(conn, room, session, true);
      }

      if (room.sessions.size >= limits.maxUsersPerRoom) {
        return conn.send(errorMessage('ROOM_FULL', 'La sala está llena'));
      }
      return attach(conn, room, createSession(room, msg.user), false);
    },

    op(conn, msg) {
      const ctx = contextOf(conn);
      if (!ctx) return;
      ctx.room.pipeline.dispatch({
        kind: 'op',
        socketId: conn.id,
        userId: ctx.session.userId,
        name: ctx.session.name,
        operation: msg.operation,
      });
    },

    resync(conn, msg) {
      const ctx = contextOf(conn);
      if (!ctx) return;
      ctx.room.pipeline.dispatch({
        kind: 'resync',
        socketId: conn.id,
        requestId: msg.requestId,
        pendingOpIds: msg.pendingOpIds,
      });
    },

    cursor(conn, msg) {
      contextOf(conn)?.session.cursor?.push(msg.x, msg.y);
    },

    typing(conn, msg) {
      contextOf(conn)?.session.typing?.push(msg.noteId, msg.text);
    },

    close(conn) {
      const ctx = contextOf(conn);
      if (!ctx) return;
      const { room, session } = ctx;

      session.conn = null;
      room.members.delete(conn.id);
      session.cursor?.dispose();
      session.cursor = null;
      // Al salir o desconectarse, el indicador de escritura desaparece para los demás
      session.typing?.stop();
      session.typing = null;

      // Se conserva la sesión 5 minutos para poder reanudarla
      session.expiryTimer = timers.setTimeout(() => {
        if (session.conn === null) room.sessions.delete(session.sessionToken);
      }, limits.sessionRetentionMs);

      broadcastPresence(room);
      if (room.members.size === 0) scheduleEmptyRoomCheck(room);
    },
  };

  return {
    handlers,
    getStats: () => ({
      rooms: rooms.size,
      sessions: [...rooms.values()].reduce((n, r) => n + r.sessions.size, 0),
      connectedUsers: [...rooms.values()].reduce((n, r) => n + r.members.size, 0),
      activeSubscriptions: tracker.active,
    }),
    destroyAll: () => { for (const room of [...rooms.values()]) destroyRoom(room); },
    // Solo para pruebas
    _rooms: rooms,
  };
};
