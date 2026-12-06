// server/index.js
// Punto de entrada del servidor (periferia imperativa).
// Sirve los archivos estáticos del cliente y del core por HTTP,
// expone GET /metrics y monta el WebSocket en /ws (websocket.js).

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachWebSocket } from './websocket.js';
import { createRoomManager } from './rooms.js';
import { createMetrics, createSubscriptionTracker } from './events.js';
import * as domain from './domain.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export const DEFAULTS = Object.freeze({
  port: Number(process.env.PORT) || 3000,
  clientDir: join(ROOT, 'client'),
  coreDir: join(ROOT, 'core'),
});

const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', // obligatorio para ES Modules en el navegador
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
});

// Función pura: decide qué archivo corresponde a una ruta URL.
// Devuelve { file } o { status } si la ruta no es válida.
export const resolveStaticPath = (urlPath, { clientDir, coreDir }) => {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes('\0')) return { status: 400 };

  const [base, relative] = decoded === '/core' || decoded.startsWith('/core/')
    ? [coreDir, decoded.slice('/core'.length)]
    : [clientDir, decoded];

  const rel = relative === '' || relative === '/' ? 'index.html' : relative.replace(/^\/+/, '');
  const root = resolve(base); // normaliza la carpeta (en Windows: C:\...)
  const file = resolve(root, rel);

  // Evita salir de la carpeta permitida (por ejemplo, /../package.json)
  if (file !== root && !file.startsWith(root + sep)) return { status: 403 };
  return { file };
};

const sendText = (res, status, text) => {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
};

const sendJson = (res, status, body) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
};

const serveStatic = async (req, res, dirs) => {
  const { file, status } = resolveStaticPath(new URL(req.url, 'http://x').pathname, dirs);
  if (status) return sendText(res, status, status === 400 ? 'Solicitud inválida' : 'Prohibido');

  try {
    const info = await stat(file);
    if (!info.isFile()) return sendText(res, 404, 'No encontrado');
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    sendText(res, 404, 'No encontrado');
  }
};

// Crea el servidor HTTP. getMetrics lo aporta events.js (paso 5);
// mientras tanto devuelve un objeto con el estado básico.
export const createHttpServer = ({
  clientDir = DEFAULTS.clientDir,
  coreDir = DEFAULTS.coreDir,
  getMetrics = () => ({ status: 'ok' }),
} = {}) => {
  const dirs = { clientDir: resolve(clientDir), coreDir: resolve(coreDir) };

  return http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendText(res, 405, 'Método no permitido');
    }

    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/metrics') {
      try {
        return sendJson(res, 200, { uptimeSeconds: Math.round(process.uptime()), ...getMetrics() });
      } catch {
        return sendJson(res, 500, { error: 'INTERNAL_ERROR' });
      }
    }

    serveStatic(req, res, dirs).catch(() => sendText(res, 500, 'Error interno'));
  });
};

// Arma la aplicación completa sin ponerla a escuchar (las pruebas la usan así)
export const createApp = ({ domainImpl = domain, wsOptions = {}, roomOptions = {}, ...options } = {}) => {
  const metrics = createMetrics();
  const tracker = createSubscriptionTracker();
  const rooms = createRoomManager({ domain: domainImpl, metrics, tracker, ...roomOptions });

  let ws = null;
  const server = createHttpServer({
    ...options,
    getMetrics: () => ({
      rooms: rooms.getStats(),
      websocket: ws?.getStats() ?? null,
      operations: metrics.snapshot(),
    }),
  });

  // WebSocket en /ws, mismo origen que la página; los handlers son los de rooms.js
  ws = attachWebSocket(server, { handlers: rooms.handlers, ...wsOptions });

  const close = async () => {
    rooms.destroyAll();   // completa los Subject y cancela las suscripciones
    await ws.close();     // cierra los sockets
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return { server, ws, rooms, metrics, tracker, close };
};

export const start = ({ port = DEFAULTS.port, ...options } = {}) => {
  const app = createApp(options);

  const shutdown = async () => {
    console.log('\nCerrando servidor...');
    setTimeout(() => process.exit(0), 3000).unref();
    await app.close();
    console.log(`Suscripciones activas al cerrar: ${app.tracker.active}`);
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  app.server.listen(port, () => console.log(`SyncBoard escuchando en http://localhost:${port}`));
  return app;
};

// Solo arranca si se ejecuta directamente (npm start), no al importarlo en las pruebas.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start();
}
