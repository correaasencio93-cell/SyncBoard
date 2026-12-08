# SyncBoard

Lienzo colaborativo en tiempo real. Varias personas entran a una sala con un código, crean y mueven notas, figuras y conectores, y ven los cambios y los cursores de los demás sin recargar la página.

Programación Funcional · UPSE · 2026-2 · Reto integrador Unidad 4.

> **Estado del documento:** las secciones marcadas con 🟡 **PENDIENTE (Tamara)** corresponden al núcleo funcional y al cliente, y las completa Tamara. Las marcadas con ⏳ se completan después de la prueba remota final y del video.

---

## Integrantes

| Integrante | Responsabilidad |
|---|---|
| Tamara Chuez Sánchez | Interfaz web (`client/`), lienzo con Canvas API, cliente WebSocket, presencia en pantalla, núcleo funcional (`core/`) y sus pruebas |
| Jean Pierre Correa Asencio | Backend (`server/`): servidor HTTP, WebSocket con `ws`, salas y sesiones, pipeline reactivo con RxJS, versionado, reconexión, métricas, pruebas del servidor y Cloudflare Tunnel |

El historial de commits identifica la contribución de cada integrante.

---

## Descripción

🟡 **PENDIENTE (Tamara):** propósito del lienzo, identidad visual y funciones de la interfaz.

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
├── tests/                  85 pruebas automatizadas
└── docs/evidencias/        registros de las pruebas remotas
```

### Núcleo funcional (`core/`)

🟡 **PENDIENTE (Tamara):** funciones puras, funciones de orden superior (`pipeline`, `withVersionBump`, `withHistory`), composición, transformación inmutable del estado y reglas de validación.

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

### Servidor → cliente

| `type` | Campos | Destino |
|---|---|---|
| `joined` | `room`, `userId`, `sessionToken`, `resumed`, `state`, `users` | Solo quien entra |
| `op:accepted` | `operation` con exactamente 8 campos: los 5 del sobre más `version`, `author` y `timestamp` | Toda la sala, incluido el emisor |
| `op:rejected` | `opId`, `error: { code, message, field? }` | Solo el emisor |
| `state` | `requestId`, `state`, `results`, `registryFloor` | Solo quien pidió el `resync` |
| `presence` | `users: [{ userId, name, color }]` | Toda la sala |
| `cursor` | `userId`, `x`, `y` | La sala, menos el emisor |
| `error` | `error: { code, message, field? }` | Quien lo causó |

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

## Política de conflictos

**Gana la última modificación aceptada por el servidor.**

- El servidor procesa las operaciones de cada sala de una en una (ver Asincronía), en el orden en que llegan.
- `baseVersion` es informativo: una operación no se rechaza por estar basada en una versión anterior.
- Si dos personas mueven la misma nota al mismo tiempo, se aceptan las dos y queda la posición de la que llegó después. Todos los clientes terminan viendo lo mismo porque aplican las mismas operaciones, en el mismo orden y con el mismo core.
- Una operación sobre un elemento ya eliminado se rechaza con `ELEMENT_NOT_FOUND` solo al emisor.
- Un reenvío idéntico se rechaza con `DUPLICATE_OP`; un `opId` reutilizado con otro contenido, con `OPID_REUSED`.

🟡 **PENDIENTE (Tamara):** cómo aplica el cliente `op:accepted` y resuelve las operaciones pendientes.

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
| `npm test` | Ejecuta las 85 pruebas automatizadas (unos 11 s) |
| `npm run check:remote -- <URL>` | Verifica un servidor local o del túnel simulando dos usuarios |

Métricas en vivo: `http://localhost:3000/metrics`, con salas, conexiones, operaciones aceptadas y rechazadas por código, operaciones por minuto, cursores recibidos frente a enviados (efecto del throttle) y suscripciones activas.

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

## Resultados de las pruebas

### Pruebas automatizadas: 85/85

| Archivo | Pruebas | Qué cubre |
|---|---|---|
| `tests/domain-contract.test.js` | 19 | Contrato entre el servidor y `core/`: forma de los resultados, pureza (argumentos congelados), determinismo, duplicados, última modificación aceptada, cascada, historial de 100 y registro de 5000 |
| `tests/protocol.test.js` | 15 | Validación pura de los mensajes del cliente |
| `tests/collaboration.test.js` | 15 | Integración con clientes WebSocket reales: salas, sincronización, rechazos, reconexión, `SESSION_REPLACED`, `ROOM_FULL`, `SERVER_FULL`, expiración, cursores, presencia, métricas y liberación de suscripciones |
| `tests/events.test.js` | 13 | Reductor puro y pipeline RxJS: `map`, `scan`, `share` (el core corre una vez por operación), consumidores aislados, `throttleTime` |
| `tests/websocket.test.js` | 10 | Capa de conexión: `NOT_JOINED`, `JOIN_TIMEOUT`, límite de 32 KB, `INTERNAL_ERROR`, rutas |
| `tests/server.test.js` | 7 | Servidor HTTP, tipos MIME, `/core/`, `/metrics`, path traversal |
| `tests/server-lifecycle.test.js` | 6 | Valores por defecto, conexión abierta tras `ROOM_FULL`/`SERVER_FULL`, apagado con `1001`, heartbeat |

🟡 **PENDIENTE (Tamara):** pruebas del núcleo funcional (`tests/core.test.js`), si se agregan.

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

🟡 **PENDIENTE (Tamara):** declaración sobre el núcleo funcional y el cliente.

---

## Video demostrativo

⏳ Enlace al video (3 a 5 minutos, con la participación de ambos integrantes): colaboración remota, reconexión y decisiones técnicas.
