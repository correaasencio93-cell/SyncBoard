// server/websocket.js
// Capa de conexión (periferia imperativa): acepta sockets en /ws, aplica
// límites y tiempos, decodifica mensajes con protocol.js y delega en los
// handlers (salas en rooms.js y pipeline RxJS en events.js).
// Aquí no hay reglas de negocio.

import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
import { LIMITS, parseMessage, validateMessage, errorMessage } from './protocol.js';

export const WS_DEFAULTS = Object.freeze({
  path: '/ws',
  maxPayload: LIMITS.maxPayloadBytes, // 32 KB
  joinTimeoutMs: 10_000,              // sin join válido en 10 s → se cierra
  heartbeatMs: 30_000,                // ping cada 30 s; sin pong → se termina
});

export const CLOSE_CODES = Object.freeze({
  JOIN_TIMEOUT: 4000,
  SESSION_REPLACED: 4001,
  SERVER_SHUTDOWN: 1001,
});

const noop = () => {};

// Handlers por defecto: los reemplaza rooms.js (paso 4)
const defaultHandlers = Object.freeze({
  join: (conn) => conn.send(errorMessage('INTERNAL_ERROR', 'Las salas aún no están disponibles')),
  op: noop,
  resync: noop,
  cursor: noop,
  typing: noop,
  close: noop,
});

const createConnection = (ws, onJoined) => {
  const conn = {
    id: `s-${randomBytes(6).toString('hex')}`, // socketId interno, nunca viaja al cliente
    joined: false,
    session: null,    // lo completa rooms.js: { userId, name, color, roomCode, ... }
    isAlive: true,
    joinTimer: null,

    send(message) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(message));
      return true;
    },

    // rooms.js lo llama cuando el join es válido
    markJoined(session) {
      conn.joined = true;
      conn.session = session;
      clearTimeout(conn.joinTimer);
      onJoined(conn);
    },

    close(code, reason) {
      ws.close(code, reason);
    },
  };
  return conn;
};

export const attachWebSocket = (server, { handlers = {}, logger = console, ...options } = {}) => {
  const config = { ...WS_DEFAULTS, ...options };
  const h = { ...defaultHandlers, ...handlers };
  const connections = new Map(); // ws → conn
  const stats = { connected: 0, joined: 0, messagesIn: 0, protocolErrors: 0, droppedCursors: 0 };

  const wss = new WebSocketServer({ server, path: config.path, maxPayload: config.maxPayload });

  // Ejecuta un handler sin dejar que una excepción tumbe el servidor
  const safely = (conn, fn, ...args) => {
    try {
      fn(conn, ...args);
    } catch (err) {
      logger.error(`[ws] error en handler (${conn.id}):`, err);
      conn.send(errorMessage('INTERNAL_ERROR', 'Error interno del servidor'));
    }
  };

  const protocolError = (conn, code, message, field) => {
    stats.protocolErrors += 1;
    conn.send(errorMessage(code, message, field));
  };

  const handleMessage = (conn, data, isBinary) => {
    stats.messagesIn += 1;
    if (isBinary) return protocolError(conn, 'MALFORMED_MESSAGE', 'Solo se aceptan mensajes de texto JSON');

    // 1) ¿Es JSON con un type conocido?
    const parsed = parseMessage(data.toString('utf8'));
    if (!parsed.ok) return protocolError(conn, parsed.error.code, parsed.error.message, parsed.error.field);

    // 2) ¿Corresponde a este momento de la conexión? (antes de validar el contenido)
    const { type } = parsed.message;
    if (!conn.joined && type !== 'join') {
      return protocolError(conn, 'NOT_JOINED', 'Primero debes entrar a una sala');
    }
    if (conn.joined && type === 'join') {
      return protocolError(conn, 'MALFORMED_MESSAGE', 'Ya estás en una sala', 'type');
    }

    // 3) ¿El contenido tiene la forma correcta?
    const result = validateMessage(parsed.message);
    if (!result.ok) {
      if (result.drop) {
        if (type === 'cursor') stats.droppedCursors += 1;  // typing descartado: sin contador propio
        return;
      }
      return protocolError(conn, result.error.code, result.error.message, result.error.field);
    }
    safely(conn, h[type], result.message);
  };

  wss.on('connection', (ws) => {
    const conn = createConnection(ws, () => { stats.joined += 1; });
    connections.set(ws, conn);
    stats.connected += 1;

    // Espera asíncrona con límite de tiempo: el join debe llegar en joinTimeoutMs
    conn.joinTimer = setTimeout(() => {
      if (!conn.joined) ws.close(CLOSE_CODES.JOIN_TIMEOUT, 'JOIN_TIMEOUT');
    }, config.joinTimeoutMs);

    ws.on('pong', () => { conn.isAlive = true; });
    ws.on('message', (data, isBinary) => handleMessage(conn, data, isBinary));
    ws.on('error', (err) => logger.error(`[ws] error de socket (${conn.id}):`, err.message));
    ws.on('close', () => {
      clearTimeout(conn.joinTimer);
      connections.delete(ws);
      stats.connected -= 1;
      if (conn.joined) {
        stats.joined -= 1;
        safely(conn, h.close);
      }
    });
  });

  // Latido: detecta conexiones muertas (por ejemplo, Wi-Fi caído sin cerrar el socket)
  const heartbeat = setInterval(() => {
    for (const [ws, conn] of connections) {
      if (!conn.isAlive) { ws.terminate(); continue; }
      conn.isAlive = false;
      ws.ping();
    }
  }, config.heartbeatMs);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));

  return {
    wss,
    getStats: () => ({ ...stats }),
    close: () => new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.close(CLOSE_CODES.SERVER_SHUTDOWN, 'SERVER_SHUTDOWN');
      wss.close(() => resolve());
    }),
  };
};
