// scripts/bot.js
// Usuario simulado para probar la interfaz sin una segunda persona.
//
// Uso:
//   npm run bot -- --room K7Q2XM                 entra a una sala existente (local)
//   npm run bot                                  crea una sala y muestra su código
//   npm run bot -- --url https://xxxx.trycloudflare.com --room K7Q2XM
//   Opciones: --name Bot  --interval 1500  --quiet
//
// Cada ciclo hace una acción: crear una nota, moverla, cambiar su texto,
// crear un rectángulo y un conector, o borrar. Mueve su cursor en círculo.
// Además revisa que los mensajes del servidor y las operaciones que llegan
// de OTROS usuarios (por ejemplo, la interfaz) cumplan el contrato v3.2.
// Ctrl + C para salir.

import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

// ---------- opciones ----------
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const base = new URL(opt('url', 'http://localhost:3000'));
const room = opt('room', null);
const name = opt('name', 'Bot');
const intervalMs = Number(opt('interval', 1500));
const quiet = args.includes('--quiet');
const wsUrl = `${base.protocol === 'https:' ? 'wss' : 'ws'}://${base.host}/ws`;

// ---------- validación del contrato (lo que la interfaz debe cumplir) ----------
const ACCEPTED_FIELDS = ['opId', 'type', 'elementId', 'payload', 'baseVersion', 'version', 'author', 'timestamp'];
const ELEMENT_FIELDS = {
  note: ['x', 'y', 'width', 'height', 'color'],
  rect: ['x', 'y', 'width', 'height', 'color'],
  ellipse: ['x', 'y', 'width', 'height', 'color'],
  connector: ['fromId', 'toId', 'color'],
};
const problems = [];
const warn = (text) => {
  problems.push(text);
  console.log(`  ⚠ CONTRATO: ${text}`);
};

const checkAccepted = (op, state) => {
  const keys = Object.keys(op).sort();
  if (keys.join() !== [...ACCEPTED_FIELDS].sort().join()) {
    warn(`op:accepted con campos ${keys.join(', ')} (se esperaban exactamente 8)`);
  }
  if (op.version !== state.version + 1) {
    warn(`op:accepted versión ${op.version}, se esperaba ${state.version + 1} (¿se perdió un mensaje?)`);
  }
  if (op.type === 'create') {
    const el = op.payload?.element;
    const required = ELEMENT_FIELDS[el?.type];
    if (!required) warn(`create con tipo de elemento desconocido: ${el?.type}`);
    else required.filter((k) => !(k in el)).forEach((k) => warn(`create de ${el.type} sin el campo ${k}`));
  }
};

// ---------- estado local mínimo (réplica que aplica op:accepted) ----------
let state = { version: 0, elements: {} };
let myId = null;
let users = [];
let mine = []; // ids de elementos creados por el bot
const pending = new Map(); // opId → { sentAt, type }
const stats = { sent: 0, accepted: 0, rejected: 0, fromOthers: 0 };

const applyAccepted = (op) => {
  const elements = { ...state.elements };
  if (op.type === 'create') elements[op.elementId] = { id: op.elementId, ...op.payload.element };
  if (op.type === 'move') elements[op.elementId] = { ...elements[op.elementId], ...op.payload };
  if (op.type === 'update') elements[op.elementId] = { ...elements[op.elementId], ...op.payload.changes };
  if (op.type === 'delete') {
    delete elements[op.elementId];
    for (const [id, e] of Object.entries(elements)) {
      if (e.type === 'connector' && (e.fromId === op.elementId || e.toId === op.elementId)) delete elements[id];
    }
  }
  state = { version: op.version, elements };
  mine = mine.filter((id) => id in elements);
};

// ---------- acciones del bot ----------
const rnd = (min, max) => Math.round(min + Math.random() * (max - min));
const shortId = () => randomUUID().slice(0, 8);
const COLORS = ['#FFE08A', '#A0E7E5', '#B4F8C8', '#FBE7C6', '#FFAEBC'];

let ws;
const send = (msg) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

const sendOp = (type, elementId, payload) => {
  const opId = `op-${randomUUID()}`;
  pending.set(opId, { sentAt: Date.now(), type });
  stats.sent += 1;
  send({ type: 'op', operation: { opId, type, elementId, payload, baseVersion: state.version } });
};

let step = 0;
const act = () => {
  step += 1;
  const myNotes = mine.filter((id) => state.elements[id]?.type === 'note');
  const choice = step % 6;
  if (choice === 1 || myNotes.length === 0) {
    const id = `bot-${shortId()}`;
    mine.push(id);
    sendOp('create', id, { element: {
      type: 'note', x: rnd(100, 1500), y: rnd(100, 900), width: 180, height: 110,
      color: COLORS[step % COLORS.length], text: `${name}: nota ${step}`,
    } });
  } else if (choice === 2 || choice === 4) {
    const id = myNotes[step % myNotes.length];
    sendOp('move', id, { x: rnd(50, 1800), y: rnd(50, 1100) });
  } else if (choice === 3) {
    const id = myNotes[step % myNotes.length];
    sendOp('update', id, { changes: { text: `${name} editó a las ${new Date().toLocaleTimeString('es-EC')}` } });
  } else if (choice === 5 && myNotes.length >= 2) {
    const id = `bot-${shortId()}`;
    mine.push(id);
    sendOp('create', id, { element: { type: 'connector', fromId: myNotes[0], toId: myNotes[1], color: '#333333' } });
  } else if (myNotes.length > 3) {
    sendOp('delete', myNotes[0], {}); // borra su nota más antigua (y sus conectores)
  }
};

let angle = 0;
const moveCursor = () => {
  angle += 0.25;
  send({ type: 'cursor', x: Math.round(900 + 300 * Math.cos(angle)), y: Math.round(600 + 200 * Math.sin(angle)) });
};

// ---------- conexión ----------
const timers = [];
const stopTimers = () => { timers.forEach(clearInterval); timers.length = 0; };

const connect = (sessionToken) => {
  ws = new WebSocket(wsUrl);
  ws.on('open', () => {
    send(room
      ? { type: 'join', user: name, create: false, room: currentRoom ?? room, ...(sessionToken && { sessionToken }) }
      : currentRoom
        ? { type: 'join', user: name, create: false, room: currentRoom, sessionToken }
        : { type: 'join', user: name, create: true });
  });

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    switch (msg.type) {
      case 'joined':
        myId = msg.userId;
        currentRoom = msg.room;
        token = msg.sessionToken;
        state = { version: msg.state.version, elements: msg.state.elements };
        users = msg.users;
        console.log(`\n✔ ${name} ${msg.resumed ? 'se reconectó a' : 'entró a'} la sala ${msg.room} (versión ${msg.state.version}, ${Object.keys(msg.state.elements).length} elementos)`);
        if (!room) console.log(`  Código para entrar desde la interfaz: ${msg.room}`);
        console.log(`  Usuarios: ${msg.users.map((u) => u.name).join(', ')}\n`);
        stopTimers();
        timers.push(setInterval(act, intervalMs));
        timers.push(setInterval(moveCursor, 100));
        timers.push(setInterval(() => {
          for (const [opId, p] of pending) {
            if (Date.now() - p.sentAt > 5000) {
              warn(`sin confirmación en 5 s para ${p.type} ${opId}`);
              pending.delete(opId);
            }
          }
        }, 1000));
        break;
      case 'op:accepted': {
        const op = msg.operation;
        const fromMe = op.author?.userId === myId;
        checkAccepted(op, state);
        applyAccepted(op);
        if (fromMe) {
          pending.delete(op.opId);
          stats.accepted += 1;
          if (!quiet) console.log(`  → v${op.version} ${op.type.padEnd(6)} ${op.elementId}`);
        } else {
          stats.fromOthers += 1;
          console.log(`  ← v${op.version} ${op.type.padEnd(6)} ${op.elementId} de ${op.author?.name}`);
        }
        break;
      }
      case 'op:rejected':
        pending.delete(msg.opId);
        stats.rejected += 1;
        console.log(`  ✖ rechazada ${msg.opId}: ${msg.error.code} ${msg.error.field ?? ''}`);
        break;
      case 'presence': {
        const before = new Set(users.map((u) => u.userId));
        const now = new Set(msg.users.map((u) => u.userId));
        msg.users.filter((u) => !before.has(u.userId)).forEach((u) => console.log(`  + ${u.name} entró (${u.color})`));
        users.filter((u) => !now.has(u.userId)).forEach((u) => console.log(`  - ${u.name} salió`));
        users = msg.users;
        break;
      }
      case 'cursor':
        break; // los cursores de los demás llegan aquí; no se imprimen para no llenar la pantalla
      case 'error':
        console.log(`  ✖ error del servidor: ${msg.error.code} — ${msg.error.message}`);
        if (['ROOM_NOT_FOUND', 'INVALID_ROOM_CODE', 'ROOM_FULL', 'SERVER_FULL', 'INVALID_USERNAME'].includes(msg.error.code)) {
          process.exit(1);
        }
        break;
      default:
        warn(`mensaje desconocido del servidor: ${msg.type}`);
    }
  });

  ws.on('close', (code) => {
    stopTimers();
    if (stopping) return;
    if (code === 4001) { console.log('Sesión abierta en otra conexión. Fin.'); process.exit(0); }
    console.log(`  … conexión cerrada (${code}); reconectando en 2 s con la misma sesión`);
    setTimeout(() => connect(token), 2000);
  });
  ws.on('error', (err) => console.log(`  ✖ ${err.message}`));
};

let currentRoom = room;
let token = null;
let stopping = false;

process.on('SIGINT', () => {
  stopping = true;
  stopTimers();
  console.log(`\nResumen de ${name}: ${stats.sent} enviadas, ${stats.accepted} aceptadas, ${stats.rejected} rechazadas, ${stats.fromOthers} recibidas de otros usuarios`);
  console.log(problems.length ? `Problemas de contrato: ${problems.length}` : 'Sin problemas de contrato.');
  ws?.close();
  setTimeout(() => process.exit(0), 200);
});

console.log(`SyncBoard · usuario simulado «${name}» → ${wsUrl}`);
connect(null);
