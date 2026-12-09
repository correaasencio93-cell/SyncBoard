// server/events.js
// Programación reactiva del servidor (contrato, sección 13).
//
//  rooms.js → dispatch(evento) → Subject de la sala
//     ├─ filter(op)              → map(author + timestamp) ─┐
//     └─ filter(resync|snapshot) ───────────────────────────┤
//                                                            → scan(reduceRoom) → share → outcomes$
//                                                                                    ├─ consumidor A: sincronización
//                                                                                    └─ consumidor B: métricas
//  cursor de cada conexión → Subject propio → throttleTime(50 ms) → difusión
//
// reduceRoom es una función pura (sin red, sin reloj, sin excepciones hacia afuera).

// RxJS 7.8: los operadores se importan directamente desde 'rxjs'
import { Subject, merge, asyncScheduler, filter, map, scan, share, throttleTime } from 'rxjs';

export const CURSOR_WINDOW_MS = 50;

// ------------------------------------------------------------------
// Contador de suscripciones activas (criterio de aceptación: debe volver a 0)
// ------------------------------------------------------------------
export const createSubscriptionTracker = () => {
  let active = 0;
  return {
    track(subscription) {
      active += 1;
      subscription.add(() => { active -= 1; }); // se ejecuta una sola vez al cerrarse
      return subscription;
    },
    get active() { return active; },
  };
};

// ------------------------------------------------------------------
// Reductor de la sala: (acumulado, evento) → acumulado nuevo con outcome
// ------------------------------------------------------------------
export const createInitialAcc = (domain) => ({
  state: domain.createInitialState(),
  registry: domain.createRegistry(),
  outcome: null,
});

const internalError = (socketId) => ({
  kind: 'error',
  socketId,
  error: { code: 'INTERNAL_ERROR', message: 'Error interno del servidor' },
});

export const reduceRoom = (domain) => (acc, event) => {
  const { socketId } = event;
  try {
    switch (event.kind) {
      case 'op': {
        const { operation, meta } = event;
        const result = domain.processOperation(acc.state, acc.registry, operation, meta);
        if (!result.ok) {
          return { ...acc, outcome: { kind: 'op', socketId, ok: false, opId: operation.opId, error: result.error } };
        }
        const accepted = {
          ...operation,
          version: result.state.version,
          author: meta.author,
          timestamp: meta.timestamp,
        };
        return { state: result.state, registry: result.registry, outcome: { kind: 'op', socketId, ok: true, operation: accepted } };
      }
      case 'snapshot':
        // join válido: el reductor solo copia session, no la lee
        return { ...acc, outcome: { kind: 'joined', socketId, state: acc.state, session: event.session } };
      case 'resync': {
        const { results, registryFloor } = domain.reconcileOps(acc.registry, event.pendingOpIds);
        return {
          ...acc,
          outcome: { kind: 'state', socketId, requestId: event.requestId, state: acc.state, results, registryFloor },
        };
      }
      default:
        return { ...acc, outcome: internalError(socketId) };
    }
  } catch {
    // Excepción inesperada (por ejemplo, un bug en el core): se conserva el acumulado anterior
    return { ...acc, outcome: internalError(socketId) };
  }
};

// ------------------------------------------------------------------
// Métricas (consumidor B)
// ------------------------------------------------------------------
export const createMetrics = (now = Date.now) => {
  const counters = {
    accepted: 0,
    rejected: 0,
    acceptedByType: {},
    rejectedByCode: {},
    resyncs: 0,
    joins: 0,
    internalErrors: 0,
    cursorsIn: 0,
    cursorsOut: 0,
  };
  let recentAccepted = []; // timestamps de las aceptadas en el último minuto

  const inc = (obj, key) => ({ ...obj, [key]: (obj[key] ?? 0) + 1 });

  return {
    record(outcome) {
      switch (outcome.kind) {
        case 'op':
          if (outcome.ok) {
            counters.accepted += 1;
            counters.acceptedByType = inc(counters.acceptedByType, outcome.operation.type);
            recentAccepted.push(now());
          } else {
            counters.rejected += 1;
            counters.rejectedByCode = inc(counters.rejectedByCode, outcome.error.code);
          }
          break;
        case 'state': counters.resyncs += 1; break;
        case 'joined': counters.joins += 1; break;
        case 'error': counters.internalErrors += 1; break;
        default: break;
      }
    },
    cursorIn() { counters.cursorsIn += 1; },
    cursorOut() { counters.cursorsOut += 1; },
    snapshot() {
      const limit = now() - 60_000;
      recentAccepted = recentAccepted.filter((t) => t > limit);
      return { ...counters, opsLastMinute: recentAccepted.length };
    },
  };
};

// ------------------------------------------------------------------
// Pipeline de una sala
// ------------------------------------------------------------------
// deliver: { toSocket(socketId, mensaje), toRoom(mensaje) } lo aporta rooms.js
export const createRoomPipeline = ({
  roomCode,
  domain,
  deliver,
  metrics,
  tracker,
  now = Date.now,
  logger = console,
}) => {
  const input$ = new Subject();

  const ops$ = input$.pipe(
    filter((e) => e.kind === 'op'),
    // map: único punto donde el servidor lee el reloj y arma el meta del core
    map((e) => ({ ...e, meta: { author: { userId: e.userId, name: e.name }, timestamp: now() } })),
  );

  const others$ = input$.pipe(filter((e) => e.kind === 'resync' || e.kind === 'snapshot'));

  const outcomes$ = merge(ops$, others$).pipe(
    scan(reduceRoom(domain), createInitialAcc(domain)),
    map((acc) => acc.outcome),
    // Multicast: un solo scan para los dos consumidores. No se reinicia si
    // un consumidor se desuscribe, para no perder el estado de la sala.
    share({ resetOnError: false, resetOnComplete: true, resetOnRefCountZero: false }),
  );

  // Consumidor A: sincronización. Es el único que escribe mensajes de edición.
  const syncSub = outcomes$.subscribe((outcome) => {
    try {
      switch (outcome.kind) {
        case 'op':
          if (outcome.ok) deliver.toRoom({ type: 'op:accepted', operation: outcome.operation });
          else deliver.toSocket(outcome.socketId, { type: 'op:rejected', opId: outcome.opId, error: outcome.error });
          break;
        case 'joined':
          deliver.toSocket(outcome.socketId, {
            type: 'joined',
            room: roomCode,
            userId: outcome.session.userId,
            sessionToken: outcome.session.sessionToken,
            resumed: outcome.session.resumed,
            state: outcome.state,
            users: outcome.session.users,
          });
          break;
        case 'state':
          deliver.toSocket(outcome.socketId, {
            type: 'state',
            requestId: outcome.requestId,
            state: outcome.state,
            results: outcome.results,
            registryFloor: outcome.registryFloor,
          });
          break;
        case 'error':
          deliver.toSocket(outcome.socketId, { type: 'error', error: outcome.error });
          break;
        default:
          break;
      }
    } catch (err) {
      logger.error(`[sala ${roomCode}] error en consumidor de sincronización:`, err);
    }
  });

  // Consumidor B: métricas. Solo lectura: no envía mensajes ni toca el estado.
  const metricsSub = outcomes$.subscribe((outcome) => {
    try {
      metrics.record(outcome);
    } catch (err) {
      logger.error(`[sala ${roomCode}] error en consumidor de métricas:`, err);
    }
  });

  tracker.track(syncSub);
  tracker.track(metricsSub);

  return {
    dispatch(event) {
      input$.next(event);
    },
    destroy() {
      input$.complete();
      syncSub.unsubscribe();
      metricsSub.unsubscribe();
    },
  };
};

// ------------------------------------------------------------------
// Escritura en tiempo real: un flujo por conexión, solo temporal (nunca toca el estado).
// throttleTime agrupa las ráfagas; el último texto siempre llega (trailing).
// Si no llega nada durante ttlMs, se emite el fin de escritura (protege ante clientes caídos).
// ------------------------------------------------------------------
export const TYPING_WINDOW_MS = 100;
export const TYPING_TTL_MS = 5_000;

export const createTypingStream = ({
  onEmit,
  tracker,
  windowMs = TYPING_WINDOW_MS,
  ttlMs = TYPING_TTL_MS,
}) => {
  const typing$ = new Subject();
  let active = false;  // lo último emitido: ¿hay un indicador visible en la sala?
  let expiry = null;
  const clearExpiry = () => {
    if (expiry !== null) { clearTimeout(expiry); expiry = null; }
  };

  const sub = tracker.track(
    typing$
      .pipe(throttleTime(windowMs, asyncScheduler, { leading: true, trailing: true }))
      .subscribe(({ noteId, text }) => {
        clearExpiry();
        if (noteId === null) {
          if (active) { active = false; onEmit(null, null); }
          return;
        }
        active = true;
        onEmit(noteId, text);
        expiry = setTimeout(() => { expiry = null; typing$.next({ noteId: null, text: null }); }, ttlMs);
      }),
  );

  return {
    push(noteId, text) {
      typing$.next({ noteId, text });
    },
    // Quita el indicador de forma síncrona (no pasa por el throttle, así no puede quedar un texto pendiente).
    stop() {
      clearExpiry();
      sub.unsubscribe();
      typing$.complete();
      if (active) { active = false; onEmit(null, null); }
    },
  };
};

// ------------------------------------------------------------------
// Cursores: un flujo por conexión, para no descartar cursores de otros usuarios
// ------------------------------------------------------------------
export const createCursorStream = ({ onEmit, metrics, tracker, windowMs = CURSOR_WINDOW_MS }) => {
  const cursor$ = new Subject();
  const sub = tracker.track(
    cursor$
      .pipe(throttleTime(windowMs, asyncScheduler, { leading: true, trailing: true }))
      .subscribe(({ x, y }) => {
        metrics.cursorOut();
        onEmit(x, y);
      }),
  );
  return {
    push(x, y) {
      metrics.cursorIn();
      cursor$.next({ x, y });
    },
    dispose() {
      cursor$.complete();
      sub.unsubscribe();
    },
  };
};
