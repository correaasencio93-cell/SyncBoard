# SyncBoard

Lienzo colaborativo en tiempo real. Varias personas entran a una sala con un código, crean y mueven notas, figuras y conectores, y ven los cambios y los cursores de los demás sin recargar la página.

Programación Funcional · UPSE · 2026-2 · Reto integrador Unidad 4.

**Estado del documento:** las secciones correspondientes al núcleo funcional y al cliente han sido completadas. Las marcadas con ⏳ quedan pendientes hasta realizar la prueba remota final y agregar el enlace del video de presentación.
---

## Integrantes

| Integrante | Responsabilidad |
|---|---|
| Tamara Chuez Sánchez | Interfaz web (`client/`), lienzo con Canvas API, cliente WebSocket, presencia en pantalla, núcleo funcional (`core/`) y sus pruebas |
| Jean Pierre Correa Asencio | Backend (`server/`): servidor HTTP, WebSocket con `ws`, salas y sesiones, pipeline reactivo con RxJS, versionado, reconexión, métricas, pruebas del servidor y Cloudflare Tunnel |

El historial de commits identifica la contribución de cada integrante.

---

## Descripción

**Propósito.** SyncBoard es un lienzo colaborativo en tiempo real. Varias personas pueden entrar a una misma sala mediante un código de 6 caracteres y trabajar sobre un espacio compartido, creando y modificando notas y figuras sin recargar la página.

**Identidad visual.** La interfaz utiliza un tema oscuro, con fondo `#15161b`, paneles `#1d1f26`, acento violeta `#7c5cff` y azul secundario `#4fa3ff`. Los estados se representan mediante verde `#3fd39a` para conexión y sincronización, y ámbar `#f5b841` para operaciones pendientes de confirmación. Cada participante tiene un color propio para identificar su nombre y cursor.

**Funciones de la interfaz (`client/`).**
- Crear salas o entrar mediante un código y un nombre.
- Visualizar el código de la sala, copiarlo y consultar el estado de conexión y sincronización.
- Crear notas, rectángulos y elipses mediante herramientas de dibujo.
- Seleccionar, mover, editar el tamaño y cambiar el color de los elementos.
- Editar el texto de las notas y guardar los cambios explícitamente.
- Eliminar elementos y utilizar atajos de teclado.
- Visualizar los participantes conectados y sus cursores remotos.

Los conectores son compatibles con el núcleo y el servidor, pero no se pueden crear desde la interfaz.

Funciones del sistema:

1. **Salas:** crear una sala o entrar con un código de 6 caracteres y un nombre. Los eventos de una sala no llegan a otra.
2. **Elementos:** notas, rectángulos, elipses y conectores; crear, editar, mover y eliminar (al eliminar un elemento se eliminan sus conectores).
3. **Sincronización inmediata:** cada cambio aceptado llega a toda la sala.
4. **Presencia:** lista de usuarios conectados con su color y cursores remotos.
5. **Historial:** cada operación registra quién la hizo y cuándo.
6. **Reconexión:** quien pierde la conexión vuelve con su misma identidad y recupera el estado completo.

---

## Arquitectura

El proyecto sigue el patrón **núcleo funcional, periferia imperativa** (*Functional Core, Imperative Shell*): las reglas de negocio viven en funciones puras de `core/`, y todo lo que tiene efectos (red, reloj, temporizadores, sockets, interfaz) vive alrededor.

```
 Navegador A ──┐                                    ┌──────────────── Servidor Node.js ─────────────────┐
 Navegador B ──┼── HTTPS / WSS ── Cloudflare ── HTTP/WS ──▶ index.js   archivos estáticos y /metrics      │
 Celular C  ───┘      Tunnel                        │      websocket.js  conexiones, límites, protocolo   │
                                                    │      rooms.js      salas, sesiones, presencia         │
                                                    │      events.js     pipeline RxJS por sala             │
                                                    │      domain.js ──▶ core/  (funciones puras)          │
                                                    └────────────────────────────────────────────────────┘
```

### Estructura del repositorio

```
SyncBoard/
├── client/                 interfaz web (Tamara)
├── core/                   núcleo funcional compartido por cliente y servidor (Tamara)
│   ├── state.js            estado de la sala, historial
│   ├── validation.js       validadores puros y de orden superior
│   ├── operations.js       validación y aplicación de create/update/move/delete
│   └── conflicts.js        registro de operaciones, duplicados, conciliación
├── server/                 backend (Jean Pierre)
│   ├── index.js            servidor HTTP, archivos estáticos, /metrics, arranque y apagado
│   ├── websocket.js        capa de conexión: /ws, límites, join con límite de tiempo, heartbeat
│   ├── protocol.js         validación pura de los mensajes cliente → servidor
│   ├── rooms.js            salas, sesiones, reanudación, presencia y cursores
│   ├── events.js           pipeline RxJS, reductor puro, consumidores y métricas
│   └── domain.js           adaptador: único punto donde el servidor importa core/
├── scripts/remote-check.js verificación automática por el túnel
├── tests/                  128 pruebas automatizadas
└── docs/evidencias/        registros de las pruebas remotas
```

### Núcleo funcional (`core/`)

El núcleo funcional sigue el principio **Functional Core, Imperative Shell**: concentra las reglas del dominio en funciones puras que reciben datos y devuelven resultados sin modificar directamente el estado original ni depender de efectos externos.

- **Funciones puras:** `validateOperation`, `applyOperation` y `processOperation` procesan operaciones y producen resultados deterministas.
- **Errores como valores:** las funciones devuelven resultados con `ok: true` cuando una operación es válida o `ok: false` cuando existe un error, evitando utilizar excepciones para los rechazos esperados.
- **Funciones de orden superior:** `pipeline` permite ejecutar validadores en secuencia y detenerse ante el primer error. `withVersionBump` incorpora el incremento de versión y `withHistory` registra los datos de cada operación.
- **Composición funcional:** las transformaciones se combinan mediante `COMMIT[tipo] = withHistory(withVersionBump(transformación))`, aplicando primero el cambio de versión y después el registro del historial.
- **Inmutabilidad:** las transformaciones generan nuevos objetos mediante copias y operadores como `...spread`, conservando el estado original.
- **Validaciones:** se comprueban los tipos de operación y elemento, dimensiones, límites del lienzo de 4000 × 3000, texto, colores y conexiones.
- **Borrado en cascada:** eliminar un elemento también elimina sus conectores asociados en una sola operación.
- **Control de duplicados:** el registro de operaciones permite distinguir entre `DUPLICATE_OP` y `OPID_REUSED`, conservando hasta 5000 operaciones.

El núcleo no lee el reloj ni depende de WebSocket, el DOM o el servidor. El autor y la marca de tiempo se reciben mediante `meta`, lo que permite probar las funciones con las mismas entradas y obtener los mismos resultados.
### Servidor (`server/`)

El servidor es la **fuente autoritativa** del estado de cada sala. Ningún archivo de `server/` contiene reglas del lienzo: valida la *forma* de los mensajes, decide *a quién* entregar cada resultado y delega el *qué* en `core/` a través de `domain.js`.

Decisiones principales:

- **Mismo origen:** la página y el WebSocket (`/ws`) se sirven desde el mismo servidor, así una sola dirección pública del túnel sirve para todo.
- **El servidor pone el autor y la hora.** El cliente envía solo cinco campos (`opId`, `type`, `elementId`, `payload`, `baseVersion`); el servidor descarta cualquier otro y añade `version`, `author` y `timestamp`. Un cliente no puede hacerse pasar por otro usuario.
- **El reloj se lee en un solo lugar:** el `map` del pipeline. El core nunca llama a `Date.now()`, por eso es determinista y se puede probar.
- **Versión por sala:** cada operación aceptada sube en 1 la versión de su sala, sin saltos.
- **Los errores esperados son valores**, no excepciones: el core devuelve `{ ok: false, error }`. Las excepciones inesperadas se capturan y el cliente recibe `INTERNAL_ERROR` sin detalles internos.

---

## Asincronía: qué es asíncrono y qué es síncrono

El servidor atiende a todos los clientes en un solo hilo mediante el **event loop** de Node.js. Ninguna operación bloquea: las esperas son eventos o temporizadores.

| Operación | Tipo | Dónde | Por qué |
|---|---|---|---|
| Aceptar conexiones y recibir mensajes WebSocket | **Asíncrona** (eventos) | `websocket.js` | Cada mensaje es un evento; mientras un cliente no escribe, el servidor atiende a los demás |
| Esperar el `join` con **límite de 10 s** | **Asíncrona con timeout** | `websocket.js` | Espera real con límite: si no llega un `join` válido, se cierra con `4000 JOIN_TIMEOUT` |
| Heartbeat (ping cada 30 s) | **Asíncrona** (temporizador) | `websocket.js` | Detecta conexiones muertas, por ejemplo un Wi-Fi caído sin cierre |
| Retención de sesión (5 min) y borrado de salas vacías (10 min) | **Asíncrona** (temporizadores) | `rooms.js` | Permite reconectar; libera memoria después |
| Throttle de cursores (50 ms) | **Asíncrona** (planificador de RxJS) | `events.js` | Agrupa ráfagas de movimiento del puntero |
| Confirmación de operaciones con **límite de 5 s** | **Asíncrona con timeout** | cliente | 🟡 **PENDIENTE (Tamara):** detalle en el cliente |
| Servir archivos estáticos | **Asíncrona** (E/S de disco) | `index.js` | Lectura de archivos con `fs/promises` |
| Validar un mensaje (`protocol.js`) | **Síncrona y pura** | `protocol.js` | Transformación de datos; no espera nada |
| Validar y aplicar una operación (`processOperation`) | **Síncrona y pura** | `core/` | Transformación del estado del dominio |
| Reducir el estado de la sala (`scan` con `reduceRoom`) | **Síncrona y pura** | `events.js` | Procesa los eventos de una sala de uno en uno |

**Consecuencia importante:** el procesamiento de una operación, desde que llega hasta que se envía `op:accepted`, ocurre **en un solo bloque síncrono**. Por eso las operaciones de una sala quedan serializadas sin bloqueos ni colas manuales: dos operaciones simultáneas nunca se mezclan.

---

## Programación reactiva: flujo de eventos con RxJS

Cada sala tiene su propio flujo de eventos. `rooms.js` publica los eventos con `dispatch`, y el pipeline los transforma:

```
 rooms.js  ── dispatch(evento) ──▶  Subject de la sala
                                        │
             ┌──────────────────────────┴─────────────────────────────┐
             ▼                                                        ▼
   filter(kind === 'op')                              filter(kind === 'resync' | 'snapshot')
             │                                                        │
   map(añade author + timestamp)                                      │
             └──────────────────────────┬─────────────────────────────┘
                                        ▼
                         merge  ──▶  scan(reduceRoom)      reductor PURO: (acumulado, evento) → acumulado
                                        │                  acumulado = { state, registry, outcome }
                                  map(acc → outcome)
                                        │
                                  share(...)               un solo scan para todos los consumidores
                            ┌───────────┴────────────┐
                            ▼                        ▼
               Consumidor A: sincronización    Consumidor B: métricas
               op:accepted → toda la sala      cuenta aceptadas, rechazadas por código,
               op:rejected → solo el emisor    resyncs, uniones, ops por minuto
               joined / state → solo quien     → GET /metrics
               lo pidió

 Cursores (flujo separado, uno por conexión):
   cursor → Subject propio → throttleTime(50 ms, { leading: true, trailing: true }) → difusión a la sala (sin eco)
```

| Operador | Uso | Justificación |
|---|---|---|
| `filter` | Separa ediciones (`op`) de `resync` y `snapshot` | Solo las ediciones necesitan autor y hora |
| `map` | Añade `author` y `timestamp` a cada `op`; extrae el `outcome` | Único punto que lee el reloj: el resto queda puro |
| `merge` | Une las ramas en orden de llegada | Conserva el orden de los eventos de la sala |
| `scan` | Aplica `reduceRoom` y acumula `{ state, registry }` | El estado de la sala es el resultado de reducir su flujo de eventos |
| `share` | Multicast a los dos consumidores | Sin `share`, cada consumidor ejecutaría su propio `scan` y el core correría dos veces por operación (hay una prueba que lo verifica) |
| `throttleTime` | 50 ms por conexión, con extremos `leading` y `trailing` | Controla las ráfagas de cursores sin perder la última posición; **no se aplica a las ediciones**, así que nunca se pierde una operación confirmada |

**Configuración de `share`:** `{ resetOnError: false, resetOnComplete: true, resetOnRefCountZero: false }`. El estado de la sala no se pierde si un consumidor se desuscribe.

**Manejo de errores:** el reductor captura las excepciones inesperadas y conserva el estado anterior; cada consumidor tiene su propio `try/catch`, así que un fallo al enviar un mensaje no detiene las métricas ni la sala.

**Liberación de suscripciones:** al borrar una sala se completa su `Subject` y se cancelan los consumidores; al desconectarse un usuario se libera su flujo de cursores. Un contador de suscripciones activas (visible en `/metrics`) vuelve a **0** al cerrar todo, y hay pruebas que lo comprueban.

---

## Protocolo de eventos WebSocket

Todos los mensajes son JSON con un campo `type`. Conexión: `wss://<host>/ws` (o `ws://localhost:3000/ws` en local).

### Cliente → servidor

| `type` | Campos | Notas |
|---|---|---|
| `join` | `user` (1–20 caracteres), `create` (boolean), `room` (si `create` es `false`), `sessionToken` (opcional, para reanudar) | Debe llegar en los primeros 10 s de la conexión |
| `op` | `operation: { opId, type, elementId, payload, baseVersion }` | `type`: `create`, `update`, `move` o `delete` |
| `resync` | `requestId`, `pendingOpIds` (opcional, máximo 200) | Pide el estado completo y el resultado de operaciones pendientes |
| `cursor` | `x`, `y` | Fuera del lienzo (4000 × 3000) se descarta sin respuesta |
| `typing` | `noteId` (texto de 1–64 caracteres, o `null` para dejar de escribir) y `text` (0–500 caracteres; no se envía si `noteId` es `null`) | Escritura temporal, no es una operación. Si no cumple la forma, se descarta sin respuesta. Ver [Escritura en tiempo real](#escritura-en-tiempo-real-evento-typing) |

### Servidor → cliente

| `type` | Campos | Destino |
|---|---|---|
| `joined` | `room`, `userId`, `sessionToken`, `resumed`, `state`, `users` | Solo quien entra |
| `op:accepted` | `operation` con exactamente 8 campos: los 5 del sobre más `version`, `author` y `timestamp` | Toda la sala, incluido el emisor |
| `op:rejected` | `opId`, `error: { code, message, field? }` | Solo el emisor |
| `state` | `requestId`, `state`, `results`, `registryFloor` | Solo quien pidió el `resync` |
| `presence` | `users: [{ userId, name, color }]` | Toda la sala |
| `cursor` | `userId`, `x`, `y` | La sala, menos el emisor |
| `typing` | `userId`, `name`, `color`, `noteId`, `text`; o solo `userId` y `noteId: null` al terminar | La sala, menos el emisor. No modifica el estado |
| `error` | `error: { code, message, field? }` | Quien lo causó |

### Escritura en tiempo real (evento `typing`)

Muestra a los demás participantes de la sala quién escribe en una nota y qué lleva escrito, letra a letra, antes de guardarlo.

**Lo que no hace:** no es una operación. No pasa por el pipeline de `op`, no cambia el estado ni el registro, no genera `op:accepted` y no se persiste. El texto definitivo sigue guardándose únicamente con la operación `update` (botón «Guardar»).

**Flujo:**

1. El cliente envía `{ "type": "typing", "noteId": "e-1", "text": "hol" }` mientras el usuario escribe. Los envíos se agrupan: como máximo uno cada 100 ms, y siempre llega el último texto.
2. Tras 2 s sin escribir, o al salir del campo o cambiar de nota, envía `{ "type": "typing", "noteId": null }`.
3. El servidor difunde a los demás `{ "type": "typing", "userId", "name", "color", "noteId", "text" }`. El emisor no recibe su propio eco.
4. El fin de escritura se difunde como `{ "type": "typing", "userId", "noteId": null }`.

**Reglas del servidor** (`server/events.js`, `createTypingStream`):

| Regla | Valor |
|---|---|
| Agrupación de envíos (throttle con extremos) | 100 ms por conexión |
| Caducidad sin actualizaciones | 5 s: si no llega nada, se emite el fin de escritura |
| Fin de escritura inmediato | Al desconectarse, al salir de la sala y al reanudar la sesión desde otra conexión |
| Liberación de recursos | `stop()` cancela el texto pendiente, emite el fin de forma síncrona y libera la suscripción |
| Almacenamiento | Solo en memoria, por sesión. No entra en `joined`, `state` ni en el registro |
| Validación | Nota (`noteId`) de 1–64 caracteres; texto de hasta 500 caracteres (mismo límite que `core/`); mensajes inválidos descartados sin respuesta |

**Compatibilidad:** los clientes anteriores no conocen `typing` y lo ignoran (su lector de mensajes tiene `default`). Las operaciones, `resync`, `joined` y `presence` no cambian.

**Límites conocidos:** un participante que entra después no recibe la escritura que ya estaba en curso; la verá en la siguiente actualización. El servidor no comprueba que la nota exista: el cliente solo envía escritura para notas que ve, y el evento no puede alterar el lienzo.

### Ejemplo: una operación aceptada

```json
{
  "type": "op:accepted",
  "operation": {
    "opId": "op-9c1e", "type": "move", "elementId": "e-1",
    "payload": { "x": 300, "y": 300 }, "baseVersion": 2,
    "version": 3, "author": { "userId": "u-3f9a1b2c", "name": "Tamara" },
    "timestamp": 1796172005000
  }
}
```

### Errores de conexión y códigos de cierre

| Situación | Respuesta | ¿Se cierra la conexión? |
|---|---|---|
| Mensaje antes del `join` | `error` `NOT_JOINED` | No |
| JSON inválido o campos mal formados | `error` `MALFORMED_MESSAGE` (con `field`) | No |
| Tipo de mensaje desconocido | `error` `UNKNOWN_MESSAGE` | No |
| Nombre o código de sala inválidos | `error` `INVALID_USERNAME` / `INVALID_ROOM_CODE` | No |
| Sala inexistente | `error` `ROOM_NOT_FOUND` | No |
| Sala con 10 identidades activas | `error` `ROOM_FULL` | No |
| Ya hay 50 salas y se intenta crear otra | `error` `SERVER_FULL` | No |
| Token inexistente, expirado o de otra sala | `error` `INVALID_SESSION` | No |
| Sin `join` válido en 10 s | — | Sí, código **4000** `JOIN_TIMEOUT` |
| La sesión se reanudó desde otra conexión | `error` `SESSION_REPLACED` a la anterior | Sí, código **4001** |
| Mensaje de más de 32 KB | — | Sí, código **1009** |
| Apagado del servidor | — | Sí, código **1001** `SERVER_SHUTDOWN` |
| Fallo inesperado | `error` `INTERNAL_ERROR` (sin detalles) | No |

Los errores de las operaciones (`ELEMENT_NOT_FOUND`, `INVALID_COLOR`, `OUT_OF_BOUNDS`, `DUPLICATE_OP`, etc.) llegan en `op:rejected` y los define el núcleo funcional.

---
## Uso del túnel (Cloudflare Tunnel)

Un integrante ejecuta el servidor y comparte una dirección pública temporal:

```bash
# Terminal 1: servidor
npm start

# Terminal 2: túnel (instalación en Windows: winget install --id Cloudflare.cloudflared)
cloudflared tunnel --url http://localhost:3000
```

`cloudflared` muestra una dirección `https://<palabras>.trycloudflare.com`. Todos abren esa dirección desde sus propios dispositivos y entran a la misma sala. La página usa HTTPS y el WebSocket usa **WSS** automáticamente, porque se sirven desde el mismo origen.

Seguridad: se usan solo datos ficticios, el servidor valida todos los mensajes y códigos de sala, la dirección del túnel no se publica y **el túnel se cierra con Ctrl+C al terminar las pruebas**.

---
## Política de conflictos

**Gana la última modificación aceptada por el servidor.**

- El servidor procesa las operaciones de cada sala de una en una (ver Asincronía), en el orden en que llegan.
- `baseVersion` es informativo: una operación no se rechaza por estar basada en una versión anterior.
- Si dos personas mueven la misma nota al mismo tiempo, se aceptan las dos y queda la posición de la que llegó después. Todos los clientes terminan viendo lo mismo porque aplican las mismas operaciones, en el mismo orden y con el mismo core.
- Una operación sobre un elemento ya eliminado se rechaza con `ELEMENT_NOT_FOUND` solo al emisor.
- Un reenvío idéntico se rechaza con `DUPLICATE_OP`; un `opId` reutilizado con otro contenido, con `OPID_REUSED`.

El cliente espera la confirmación del servidor después de enviar una operación. Cada segundo revisa las operaciones pendientes y, si alguna supera los 5 segundos sin confirmación, la marca como no confirmada y solicita una reconciliación (`resync`). No reenvía automáticamente la operación. Este mecanismo evita asumir que el servidor aceptó un cambio cuando todavía no se conoce su resultado.
El cliente procesa las confirmaciones del servidor mediante `op:accepted` y mantiene el estado compartido sincronizado sin aplicar cambios optimistas.

- **Confirmación:** cuando llega `op:accepted`, el cliente comprueba la versión recibida. Si ya está reflejada, ignora el mensaje.
- **Continuidad de versiones:** si detecta un salto de versión, solicita un `resync` para recuperar el estado correcto.
- **Aplicación:** si la versión es la esperada, aplica la operación mediante `processOperation` y comprueba que la versión resultante coincida con la recibida.
- **Error de aplicación:** si falla la aplicación o no coincide la versión, solicita una reconciliación.
- **Rechazo:** al recibir `op:rejected`, elimina la operación de la lista de pendientes, descarta su posición temporal y muestra el error correspondiente.
- **Reconciliación:** al recibir `state`, compara las operaciones pendientes con los resultados del servidor y el `registryFloor`. Las operaciones pueden quedar identificadas como aceptadas o no aceptadas; cuando ya no es posible verificar su resultado, se clasifican como no verificables.

Las operaciones pendientes se conservan en memoria. Si se pierde definitivamente la conexión, su resultado puede quedar desconocido: el cliente no las reenvía automáticamente y advierte que no pudo verificar su resultado. Si se recarga la página antes de recibir confirmación, las operaciones pendientes pueden perderse.

El estado compartido solo se actualiza con `joined`, `op:accepted` y `state`. Las posiciones temporales durante el arrastre son locales y no representan cambios confirmados por el servidor.
---

## Reconexión y recuperación del estado

1. Al entrar, el servidor entrega un `sessionToken` secreto de 144 bits.
2. Si la conexión se pierde, la sesión se conserva **5 minutos**.
3. El cliente vuelve a enviar `join` con su `sessionToken` y recibe `joined` con `resumed: true`, **el mismo `userId`, nombre y color**, y el **estado completo** de la sala, incluidos los cambios que hicieron los demás mientras estaba fuera.
4. Si tenía operaciones sin confirmar, pide `resync` con sus `opId`, y el servidor responde cuáles se aceptaron.
5. Si la misma sesión se abre en otra conexión, la anterior se cierra con `SESSION_REPLACED`.

Límite conocido: el estado vive solo en memoria. Si el servidor se reinicia, las salas desaparecen y el cliente recibe `ROOM_NOT_FOUND`.

---

## Instalación y ejecución

Requisitos: **Node.js 20 o 22 LTS**.

```bash
git clone https://github.com/correaasencio93-cell/SyncBoard.git
cd SyncBoard
npm install
npm start
```

Abrir `http://localhost:3000`.

| Comando | Qué hace |
|---|---|
| `npm start` | Inicia el servidor en el puerto 3000 (variable `PORT` para cambiarlo) |
| `npm test` | Ejecuta las 128 pruebas automatizadas (unos 12 s) |
| `npm run check:remote -- <URL>` | Verifica un servidor local o del túnel simulando dos usuarios |

Métricas en vivo: `http://localhost:3000/metrics`, con salas, conexiones, operaciones aceptadas y rechazadas por código, operaciones por minuto, cursores recibidos frente a enviados (efecto del throttle) y suscripciones activas.

---

## Resultados de las pruebas

### Pruebas automatizadas: 128/128

| Archivo | Pruebas | Qué cubre |
|---|---|---|
| `tests/domain-contract.test.js` | 19 | Contrato entre el servidor y `core/`: forma de los resultados, pureza (argumentos congelados), determinismo, duplicados, última modificación aceptada, cascada, historial de 100 y registro de 5000 |
| `tests/protocol.test.js` | 15 | Validación pura de los mensajes del cliente |
| `tests/collaboration.test.js` | 15 | Integración con clientes WebSocket reales: salas, sincronización, rechazos, reconexión, `SESSION_REPLACED`, `ROOM_FULL`, `SERVER_FULL`, expiración, cursores, presencia, métricas y liberación de suscripciones |
| `tests/events.test.js` | 13 | Reductor puro y pipeline RxJS: `map`, `scan`, `share` (el core corre una vez por operación), consumidores aislados, `throttleTime` |
| `tests/websocket.test.js` | 10 | Capa de conexión: `NOT_JOINED`, `JOIN_TIMEOUT`, límite de 32 KB, `INTERNAL_ERROR`, rutas |
| `tests/server.test.js` | 7 | Servidor HTTP, tipos MIME, `/core/`, `/metrics`, path traversal |
| `tests/server-lifecycle.test.js` | 6 | Valores por defecto, conexión abierta tras `ROOM_FULL`/`SERVER_FULL`, apagado con `1001`, heartbeat |
| `tests/typing-protocol.test.js` | 8 | Validación del evento `typing`: forma, límite de 500 caracteres (por caracteres, no por unidades UTF-16), descarte sin respuesta |
| `tests/typing-stream.test.js` | 9 | Flujo de escritura del servidor: agrupación, fin que no adelanta al texto pendiente, `stop()` síncrono, caducidad de 5 s, liberación de suscripciones |
| `tests/typing-client.test.js` | 16 | Estado de los demás (sin mutar el anterior, caducidad, agrupación por nota) y emisor local (ventana de envío, cambio de nota, pausa de 2 s, `reset` sin envío) con reloj falso |
| `tests/typing-sync.test.js` | 10 | Integración con clientes WebSocket reales: difusión sin eco, sin operaciones ni cambios de estado, guardado definitivo intacto, fin al cerrar y al reanudar, ráfagas agrupadas, tres participantes |

El núcleo funcional no cuenta con un archivo independiente `tests/core.test.js`. Sus funciones se ejercitan indirectamente mediante las 19 pruebas de `tests/domain-contract.test.js`, escritas por Jean Pierre. Estas pruebas utilizan el adaptador `server/domain.js` y verifican el contrato entre el servidor y el núcleo real: estado inicial, inmutabilidad, determinismo, validaciones, versionado, historial, borrado en cascada, registro de conflictos y conciliación de operaciones. Las 19 pruebas pasan y ninguna está omitida.
### Pruebas remotas

| Fecha | Prueba | Resultado | Evidencia |
|---|---|---|---|
| 6 dic 2026 | Backend por Cloudflare Tunnel (WSS), dos usuarios simulados | 9/9 correctas; latencia ≈ 160 ms | [docs/evidencias/2026-12-06-tunel-backend.md](docs/evidencias/2026-12-06-tunel-backend.md) |
| ⏳ | Prueba colaborativa con varios dispositivos y la interfaz: edición simultánea, aislamiento de salas, conflicto y reconexión | ⏳ | ⏳ |

---

## Limitaciones conocidas y trabajo futuro

- **Sin persistencia:** las salas viven en memoria y se pierden al reiniciar el servidor (el reto no exige persistencia).
- **Costo del registro inmutable:** con el registro lleno (5000 operaciones), cada operación tarda entre 1 y 3 ms, porque se copia el registro para no mutarlo. Es aceptable para un lienzo editado por personas; se eligió la inmutabilidad a cambio de ese costo lineal.
- **Sin límite de elementos por sala:** el snapshot de `joined` crece con la cantidad de elementos.
- **Duplicados antiguos:** un reenvío de una operación que ya salió del registro (más de 5000 operaciones después) no se detecta como duplicado.
- Casos de reconexión poco probables definidos en el contrato técnico pero no implementados en el cliente (sala llena justo al expirar la sesión con operaciones pendientes).

---

## Declaración del uso de inteligencia artificial

**Jean Pierre Correa Asencio (backend):** se utilizó Claude (Anthropic) como asistente de programación para revisar los contratos técnicos, generar el código del servidor y sus pruebas, y depurar errores. Cada paso se verificó ejecutando las pruebas automatizadas en la computadora del integrante (Windows) y con ejecuciones reales del servidor. Así se detectaron y corrigieron, por ejemplo, un fallo de rutas que solo ocurría en Windows y un orden incorrecto de validación que respondía `MALFORMED_MESSAGE` donde el contrato exige `NOT_JOINED`. El funcionamiento por internet se comprobó con el túnel de Cloudflare. Los commits generados con ayuda de IA lo indican con la línea `Co-Authored-By`.

**Tamara Chuez Sánchez (interfaz web `client/` y núcleo funcional `core/`):** Claude (Anthropic) generó la implementación de `client/` y `core/`. Yo me encargue de definir los requisitos, orientar el desarrollo, revisar los resultados, solicitar correcciones y verificar el funcionamiento ejecutando `npm test` y pruebas E2E de navegador. Las pruebas E2E de la interfaz se encuentran fuera del repositorio y no forman parte de `npm test`.

---

## Video demostrativo

⏳ Enlace al video (3 a 5 minutos, con la participación de ambos integrantes): colaboración remota, reconexión y decisiones técnicas.
