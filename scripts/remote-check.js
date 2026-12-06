// scripts/remote-check.js
// Verifica el servidor a través de una URL (local o del túnel de Cloudflare).
//
// Uso:
//   npm run check:remote -- https://xxxx.trycloudflare.com
//   npm run check:remote -- http://localhost:3000
//
// Simula dos usuarios (A y B) y comprueba: HTTP, WebSocket seguro (wss),
// sincronización, rechazo de operaciones inválidas, aislamiento entre salas,
// reconexión con sessionToken y resync. Imprime un informe con latencias.
// Usa datos ficticios; no envía nada fuera del servidor indicado.

import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

const target = process.argv[2];
if (!target || !/^https?:\/\//.test(target)) {
  console.error('Uso: npm run check:remote -- https://xxxx.trycloudflare.com');
  process.exit(1);
}

const base = new URL(target);
const wsUrl = `${base.protocol === 'https:' ? 'wss' : 'ws'}://${base.host}/ws`;
const TIMEOUT_MS = 8000;
const results = [];

const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const connect = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(wsUrl);
  const inbox = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  ws.json = (obj) => ws.send(JSON.stringify(obj));
  ws.waitFor = (match, ms = TIMEOUT_MS) => {
    const fn = typeof match === 'string' ? (m) => m.type === match : match;
    const i = inbox.findIndex(fn);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('tiempo agotado esperando respuesta')), ms);
      waiters.push({ match: fn, resolve: (m) => { clearTimeout(t); res(m); } });
    });
  };
  ws.inbox = inbox;
  ws.closed = new Promise((res) => ws.on('close', res));
  const t = setTimeout(() => reject(new Error('no se pudo abrir el WebSocket')), TIMEOUT_MS);
  ws.on('open', () => { clearTimeout(t); resolve(ws); });
  ws.on('error', (err) => { clearTimeout(t); reject(err); });
});

const timed = async (fn) => {
  const start = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - start) };
};

const note = (elementId, baseVersion) => ({
  opId: `op-${randomUUID()}`,
  type: 'create',
  elementId,
  baseVersion,
  payload: { element: { type: 'note', x: 100, y: 100, width: 160, height: 100, color: '#FFE08A', text: 'Prueba remota' } },
});

const run = async () => {
  console.log(`\nSyncBoard · verificación remota`);
  console.log(`HTTP: ${base.origin}`);
  console.log(`WS:   ${wsUrl}\n`);

  // 1. HTTP
  const metricsRes = await fetch(new URL('/metrics', base));
  record('HTTP /metrics responde', metricsRes.ok, `estado ${metricsRes.status}`);

  // 2. Crear sala (usuario A)
  const a = await connect();
  record(`WebSocket abierto (${wsUrl.startsWith('wss') ? 'wss seguro' : 'ws local'})`, true);
  const { value: ja, ms: joinMs } = await timed(async () => {
    a.json({ type: 'join', user: 'Prueba A', create: true });
    return a.waitFor('joined');
  });
  record('A crea una sala', /^[A-Z0-9]{6}$/.test(ja.room), `sala ${ja.room}, ${joinMs} ms`);

  // 3. Entrar a la sala (usuario B)
  const b = await connect();
  b.json({ type: 'join', user: 'Prueba B', create: false, room: ja.room });
  const jb = await b.waitFor('joined');
  record('B entra a la misma sala', jb.users.length === 2, `${jb.users.length} usuarios`);

  // 4. Sincronización: A crea una nota, B la recibe
  const op1 = note('e-remota-1', jb.state.version);
  const { value: accB, ms: syncMs } = await timed(async () => {
    a.json({ type: 'op', operation: op1 });
    return b.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === op1.opId);
  });
  record('B recibe la operación de A', accB.operation.author.userId === ja.userId,
    `versión ${accB.operation.version}, ${syncMs} ms`);

  // 5. Operación inválida: solo el emisor recibe el rechazo
  b.json({ type: 'op', operation: { opId: `op-${randomUUID()}`, type: 'move', elementId: 'no-existe', payload: { x: 1, y: 1 }, baseVersion: 1 } });
  const rej = await b.waitFor('op:rejected');
  record('Operación inválida rechazada', rej.error.code === 'ELEMENT_NOT_FOUND', rej.error.code);

  // 6. Aislamiento: una tercera conexión en otra sala no recibe nada de la sala de A
  const c = await connect();
  c.json({ type: 'join', user: 'Prueba C', create: true });
  const jc = await c.waitFor('joined');
  const op2 = note('e-remota-2', 1);
  a.json({ type: 'op', operation: op2 });
  await b.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === op2.opId);
  await new Promise((r) => setTimeout(r, 300));
  const leaked = c.inbox.some((m) => m.type === 'op:accepted');
  record('Aislamiento entre salas', !leaked && jc.room !== ja.room, `sala ${jc.room} no recibió eventos de ${ja.room}`);
  c.close();

  // 7. Desconectar B y reconectar con su sessionToken
  b.terminate(); // simula pérdida de red
  await b.closed;
  const op3 = note('e-remota-3', 2);
  a.json({ type: 'op', operation: op3 }); // cambio mientras B está desconectado
  await a.waitFor((m) => m.type === 'op:accepted' && m.operation.opId === op3.opId);

  const b2 = await connect();
  const { value: jb2, ms: resumeMs } = await timed(async () => {
    b2.json({ type: 'join', user: 'Prueba B', create: false, room: ja.room, sessionToken: jb.sessionToken });
    return b2.waitFor('joined');
  });
  const recovered = jb2.resumed && jb2.userId === jb.userId && 'e-remota-3' in jb2.state.elements;
  record('Reconexión recupera identidad y estado', recovered,
    `resumed=${jb2.resumed}, versión ${jb2.state.version}, ${resumeMs} ms`);

  // 8. Resync de una operación pendiente
  b2.json({ type: 'resync', requestId: `rs-${randomUUID()}`, pendingOpIds: [op1.opId, 'op-nunca-enviada'] });
  const st = await b2.waitFor('state');
  const okResults = st.results[0].status === 'accepted' && st.results[1].status === 'not_accepted';
  record('Resync concilia operaciones pendientes', okResults, `registryFloor ${st.registryFloor}`);

  a.close();
  b2.close();
};

run()
  .catch((err) => record('Error inesperado', false, err.message))
  .finally(() => {
    const passed = results.filter((r) => r.ok).length;
    console.log(`\nResultado: ${passed}/${results.length} comprobaciones correctas`);
    console.log(`Fecha: ${new Date().toLocaleString('es-EC')}\n`);
    process.exit(passed === results.length ? 0 : 1);
  });
