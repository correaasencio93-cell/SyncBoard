# Prueba remota del backend por Cloudflare Tunnel

- **Fecha:** 6 de diciembre de 2026, 18:21 (UTC-5)
- **Responsable:** Jean Pierre Correa Asencio
- **Servidor:** Windows, Node.js, `npm start` en `http://localhost:3000`
- **Túnel:** `cloudflared` 2026.12.0, Quick Tunnel (`cloudflared tunnel --url http://localhost:3000`), conexión QUIC por el nodo `mia09`
- **Herramienta:** `npm run check:remote -- <URL del túnel>` (`scripts/remote-check.js`), que simula dos usuarios con datos ficticios
- **Alcance:** solo backend (el frontend todavía no estaba integrado). La prueba con varios dispositivos y la interfaz se registra aparte.

## Resultado

```
SyncBoard · verificación remota
HTTP: https://<túnel>.trycloudflare.com
WS:   wss://<túnel>.trycloudflare.com/ws

✔ HTTP /metrics responde — estado 200
✔ WebSocket abierto (wss seguro)
✔ A crea una sala — sala 325DQW, 171 ms
✔ B entra a la misma sala — 2 usuarios
✔ B recibe la operación de A — versión 1, 161 ms
✔ Operación inválida rechazada — ELEMENT_NOT_FOUND
✔ Aislamiento entre salas — sala 4L1R2F no recibió eventos de 325DQW
✔ Reconexión recupera identidad y estado — resumed=true, versión 3, 161 ms
✔ Resync concilia operaciones pendientes — registryFloor 0

Resultado: 9/9 comprobaciones correctas
```

## Conclusiones

- La interfaz y el WebSocket funcionan desde el mismo origen público: HTTPS para la página y WSS para `/ws`.
- La latencia de ida y vuelta por el túnel fue de unos 160–170 ms, frente a 1–7 ms en local.
- Durante la desconexión de B, A hizo un cambio. Al reconectarse con su `sessionToken`, B recuperó su identidad (`resumed: true`, mismo `userId`) y el estado completo, incluido ese cambio (versión 3).
- El túnel se cerró al terminar la prueba. La URL temporal no se publica.
