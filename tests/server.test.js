// tests/server.test.js
// Pruebas del servidor HTTP (paso 2). Ejecutar con: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHttpServer, resolveStaticPath } from '../server/index.js';

let dir, server, baseUrl;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'syncboard-'));
  await mkdir(join(dir, 'client', 'js'), { recursive: true });
  await mkdir(join(dir, 'core'), { recursive: true });
  await writeFile(join(dir, 'client', 'index.html'), '<h1>SyncBoard</h1>');
  await writeFile(join(dir, 'client', 'js', 'app.js'), 'export const x = 1;');
  await writeFile(join(dir, 'core', 'state.js'), 'export const y = 2;');
  await writeFile(join(dir, 'secreto.txt'), 'no debe verse');

  server = createHttpServer({
    clientDir: join(dir, 'client'),
    coreDir: join(dir, 'core'),
    getMetrics: () => ({ rooms: 0 }),
  });
  await new Promise((r) => server.listen(0, r)); // puerto libre al azar
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

test('GET / devuelve client/index.html', async () => {
  const res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(await res.text(), '<h1>SyncBoard</h1>');
});

test('los .js se sirven como text/javascript (necesario para ES Modules)', async () => {
  const res = await fetch(`${baseUrl}/js/app.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/javascript/);
});

test('/core/ sirve los archivos del núcleo funcional', async () => {
  const res = await fetch(`${baseUrl}/core/state.js`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'export const y = 2;');
});

test('GET /metrics responde JSON con las métricas', async () => {
  const res = await fetch(`${baseUrl}/metrics`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rooms, 0);
  assert.equal(typeof body.uptimeSeconds, 'number');
});

test('archivo inexistente → 404', async () => {
  const res = await fetch(`${baseUrl}/no-existe.js`);
  assert.equal(res.status, 404);
});

test('métodos distintos de GET/HEAD → 405', async () => {
  const res = await fetch(`${baseUrl}/`, { method: 'POST' });
  assert.equal(res.status, 405);
});

test('resolveStaticPath bloquea salir de la carpeta (path traversal)', () => {
  // join + resolve producen rutas válidas tanto en Windows como en Linux/Mac
  const app = resolve(tmpdir(), 'app');
  const dirs = { clientDir: join(app, 'client'), coreDir: join(app, 'core') };
  assert.deepEqual(resolveStaticPath('/%2e%2e/secreto.txt', dirs), { status: 403 });
  assert.deepEqual(resolveStaticPath('/core/%2e%2e/package.json', dirs), { status: 403 });
  assert.deepEqual(resolveStaticPath('/%E0%A4%A', dirs), { status: 400 });
  assert.deepEqual(resolveStaticPath('/', dirs), { file: join(app, 'client', 'index.html') });
  assert.deepEqual(resolveStaticPath('/core/state.js', dirs), { file: join(app, 'core', 'state.js') });
});
