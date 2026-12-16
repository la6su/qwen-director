#!/usr/bin/env node
/**
 * (продолжение): локальный smoke для scripts/director_web_local.mjs.
 *
 * Полностью изолированный прогон на случайных loopback-портах:
 * - фикстурный dist во временном каталоге (index, ассеты, симлинк наружу);
 * - mock API-upstream (только 127.0.0.1, случайный порт) с проверкой Bearer,
 *   Range, потоковой выдачи, редиректов и заголовков;
 * - реальный API, БД, docker, .env и сеть вне loopback не используются.
 *
 * Удалению подлежат только временные фикстуры, созданные этим прогоном.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDirectorWebLocalServer } from './director_web_local.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.join(SCRIPT_DIR, 'director_web_local.mjs');
const TEST_TOKEN = 'smoke-test-token-not-real';
const CLIENT_SECRET = 'client-secret-should-not-pass';
const INDEX_MARKER = 'QWEN_DIRECTOR_SMOKE_INDEX_MARKER';
const OUTSIDE_MARKER = 'QWEN_SMOKE_OUTSIDE_SECRET';

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`PASS ${name}`);
}

async function getFreePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function listenOnPort(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function request(port, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Raw-запрос без заголовка Host (для проверки отклонения). */
function rawRequestNoHost(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET / HTTP/1.1\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

async function startMockUpstream() {
  const seen = [];
  const media = Buffer.alloc(100);
  for (let i = 0; i < media.length; i += 1) media[i] = 65 + (i % 26);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    seen.push({ method: req.method, path: req.url, headers: { ...req.headers } });
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${TEST_TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'MOCK_UNAUTHORIZED' }));
        return;
      }
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/ready') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ready: true }));
        return;
      }
      if (url.pathname === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        res.end('director_smoke_metric 1\n');
        return;
      }
      if (url.pathname === '/v1/ping' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pong: true }));
        return;
      }
      if (url.pathname === '/v1/echo' && req.method === 'POST') {
        const outHeaders = { 'content-type': 'application/json' };
        if (req.headers['x-director-idempotency']) {
          outHeaders['x-director-idempotency'] = req.headers['x-director-idempotency'];
        }
        res.writeHead(200, outHeaders);
        res.end(
          JSON.stringify({
            // Не возвращаем сам токен: только факты об авторизации, чтобы
            // проверка утечки оставалась честной.
            authPresent: Boolean(req.headers.authorization),
            authIsServerToken: req.headers.authorization === `Bearer ${TEST_TOKEN}`,
            authIsClientSecret: req.headers.authorization === `Bearer ${CLIENT_SECRET}`,
            cookie: req.headers.cookie ?? null,
            customClient: req.headers['x-custom-client'] ?? null,
            origin: req.headers.origin ?? null,
            fetchSite: req.headers['sec-fetch-site'] ?? null,
            idem: req.headers['x-director-idempotency'] ?? null,
            body: bodyText ? JSON.parse(bodyText) : null,
          }),
        );
        return;
      }
      if (url.pathname === '/v1/media/sample.mp4' && req.method === 'GET') {
        const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' };
        const range = req.headers.range;
        if (typeof range === 'string' && /^bytes=\d*-\d*$/.test(range.trim())) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
          let start = 0;
          let end = media.length - 1;
          if (match[1] === '') {
            start = Math.max(0, media.length - Number(match[2]));
          } else {
            start = Number(match[1]);
            if (match[2] !== '') end = Math.min(Number(match[2]), media.length - 1);
          }
          headers['content-range'] = `bytes ${start}-${end}/${media.length}`;
          res.writeHead(206, headers);
          res.end(media.subarray(start, end + 1));
          return;
        }
        headers['content-length'] = String(media.length);
        res.writeHead(200, headers);
        res.end(media);
        return;
      }
      if (url.pathname === '/v1/stream' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: chunk-1\n\n');
        setTimeout(() => {
          res.write('data: chunk-2\n\n');
          res.end();
        }, 250);
        return;
      }
      if (url.pathname === '/v1/redirect' && req.method === 'GET') {
        res.writeHead(302, { location: 'http://evil.example.com/steal' });
        res.end();
        return;
      }
      if (url.pathname.startsWith('/v1/admin')) {
        // Ловушка: этот маршрут не должен доходить до upstream.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'ADMIN_REACHED_MUST_NOT_HAPPEN' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'MOCK_NOT_FOUND' }));
    });
  });
  const address = await listenOnPort(server, await getFreePort());
  return { server, seen, url: `http://127.0.0.1:${address.port}` };
}

async function createFixtures() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwendirector-web-smoke-'));
  const distDir = path.join(base, 'dist');
  const outsideDir = path.join(base, 'outside');
  await fsp.mkdir(path.join(distDir, 'assets'), { recursive: true });
  await fsp.mkdir(path.join(distDir, 'nested', 'dir'), { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, 'secret-outside.txt');
  await fsp.writeFile(outsideSecret, `${OUTSIDE_MARKER}\n`, 'utf8');

  await fsp.writeFile(path.join(distDir, 'index.html'), `<html><body>${INDEX_MARKER}</body></html>\n`, 'utf8');
  await fsp.writeFile(path.join(distDir, 'assets', 'app.js'), "console.log('smoke');\n", 'utf8');
  await fsp.writeFile(path.join(distDir, 'assets', 'data.json'), '{"smoke":true}\n', 'utf8');
  await fsp.writeFile(path.join(distDir, 'nested', 'dir', 'file.txt'), 'nested text\n', 'utf8');
  // Симлинк наружу из dist: отдаваться не должен.
  await fsp.symlink(outsideSecret, path.join(distDir, 'link-out'));
  return { base, distDir, outsideSecret };
}

async function main() {
  const fixtures = await createFixtures();
  const mock = await startMockUpstream();
  const app = createDirectorWebLocalServer({
    distDir: fixtures.distDir,
    host: '127.0.0.1',
    port: 0,
    upstreamUrl: mock.url,
    token: TEST_TOKEN,
  });
  const address = await app.listen();
  const port = address.port;
  const ownOrigin = `http://127.0.0.1:${port}`;
  const allResponses = [];
  const track = (response, label = '?') => {
    response.label = label;
    allResponses.push(response);
    return response;
  };

  try {
    // 1. Fail-closed без токена и с не-loopback целью.
    assert.throws(() => createDirectorWebLocalServer({ distDir: fixtures.distDir, port: 0, upstreamUrl: mock.url, token: '' }), /QWEN_API_TOKEN_REQUIRED/);
    assert.throws(() => createDirectorWebLocalServer({ distDir: fixtures.distDir, port: 0, upstreamUrl: mock.url, token: '   ' }), /QWEN_API_TOKEN_REQUIRED/);
    assert.throws(() => createDirectorWebLocalServer({ distDir: fixtures.distDir, port: 0, upstreamUrl: 'http://example.com:4310', token: TEST_TOKEN }), /WEB_UPSTREAM_MUST_BE_LOOPBACK_HTTP/);
    assert.throws(() => createDirectorWebLocalServer({ distDir: fixtures.distDir, port: 0, upstreamUrl: 'https://127.0.0.1:4310', token: TEST_TOKEN }), /WEB_UPSTREAM_MUST_BE_LOOPBACK_HTTP/);
    ok('factory: без токена и с чужой целью не стартует');

    // 2. Статика: index, MIME, security-заголовки, без CORS.
    const index = track(await request(port, { path: '/' }));
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /^text\/html/);
    assert.equal(index.headers['cache-control'], 'no-store');
    assert.equal(index.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(index.headers['x-frame-options'], 'DENY');
    assert.match(index.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(index.headers['access-control-allow-origin'], undefined);
    assert.ok(index.body.includes(INDEX_MARKER));
    ok('статика: index no-store, CORP same-origin, frame deny, без CORS');

    const js = track(await request(port, { path: '/assets/app.js' }));
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /^text\/javascript/);
    const json = track(await request(port, { path: '/assets/data.json' }));
    assert.match(json.headers['content-type'], /^application\/json/);
    const nested = track(await request(port, { path: '/nested/dir/file.txt' }));
    assert.match(nested.headers['content-type'], /^text\/plain/);
    ok('статика: MIME для js/json/txt');

    // 3. HEAD и условный 304.
    const head = track(await request(port, { method: 'HEAD', path: '/assets/app.js' }));
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.ok(Number(head.headers['content-length']) > 0);
    const etag = js.headers.etag;
    assert.ok(etag);
    const conditional = track(await request(port, { path: '/assets/app.js', headers: { 'if-none-match': etag } }));
    assert.equal(conditional.status, 304);
    ok('статика: HEAD без тела, 304 по ETag');

    // 4. Обход каталогов и симлинки.
    const traversalPaths = [
      '/%2e%2e/secret-outside.txt',
      '/assets/%2e%2e/%2e%2e/outside/secret-outside.txt',
      '/../outside/secret-outside.txt',
      '/assets/../../../etc/passwd',
    ];
    for (const traversalPath of traversalPaths) {
      const response = track(await request(port, { path: traversalPath }));
      assert.notEqual(response.status, 200, `traversal ${traversalPath} не должен отдаваться`);
      assert.ok(!response.body.includes(OUTSIDE_MARKER), `утечка через ${traversalPath}`);
      assert.ok(!response.body.includes('root:'), `утечка /etc/passwd через ${traversalPath}`);
    }
    const symlink = track(await request(port, { path: '/link-out' }));
    assert.notEqual(symlink.status, 200);
    assert.ok(!symlink.body.includes(OUTSIDE_MARKER));
    const missing = track(await request(port, { path: '/nope' }));
    assert.equal(missing.status, 404);
    ok('статика: обход каталогов и симлинки отклонены');

    // 5. Host: только 127.0.0.1:<port> либо localhost:<port>.
    const badHost = track(await request(port, { path: '/', headers: { Host: 'evil.example:14173' } }));
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).code, 'UNEXPECTED_HOST');
    const wrongPortHost = track(await request(port, { path: '/', headers: { Host: `127.0.0.1:${port + 1}` } }));
    assert.equal(wrongPortHost.status, 403);
    // Node сам может ответить 400 на HTTP/1.1 без Host; главное — отказ.
    const noHostRaw = await rawRequestNoHost(port);
    assert.match(noHostRaw, /^HTTP\/1\.1 (400|403)/);
    const localHost = track(await request(port, { path: '/', headers: { Host: `localhost:${port}` } }));
    assert.equal(localHost.status, 200);
    ok('host: чужой/пустой Host отклонён, localhost:<port> принят');

    // 6. Origin и Sec-Fetch-Site.
    const foreignOrigin = track(await request(port, { path: '/', headers: { Origin: 'http://evil.example' } }));
    assert.equal(foreignOrigin.status, 403);
    assert.equal(JSON.parse(foreignOrigin.body).code, 'FOREIGN_ORIGIN');
    const crossSite = track(await request(port, { path: '/', headers: { 'sec-fetch-site': 'cross-site' } }));
    assert.equal(crossSite.status, 403);
    assert.equal(JSON.parse(crossSite.body).code, 'CROSS_SITE_REQUEST');
    ok('origin/fetch-site: чужой Origin и cross-site отклонены');

    // 7. Мутации: только с точным Origin своего Host.
    const mockSeenBefore = mock.seen.length;
    const noOriginPost = track(await request(port, { method: 'POST', path: '/v1/ping' }));
    assert.equal(noOriginPost.status, 403);
    assert.equal(JSON.parse(noOriginPost.body).code, 'MUTATION_ORIGIN_REQUIRED');
    const foreignOriginPost = track(await request(port, { method: 'POST', path: '/v1/ping', headers: { Origin: 'http://evil.example' } }));
    assert.equal(foreignOriginPost.status, 403);
    assert.equal(mock.seen.length, mockSeenBefore, 'отклонённая мутация не должна доходить до upstream');
    ok('мутации: без точного Origin отклонены, до upstream не доходят');

    // 8. Прокси: токен добавляет сервер, заголовки клиента не проходят.
    const echo = track(
      await request(port, {
        method: 'POST',
        path: '/v1/echo',
        headers: {
          Origin: ownOrigin,
          'content-type': 'application/json',
          Authorization: `Bearer ${CLIENT_SECRET}`,
          Cookie: 'session=abc',
          'X-Custom-Client': 'leak-check',
        },
        body: JSON.stringify({ hello: 'world' }),
      }),
    );
    assert.equal(echo.status, 200);
    const echoed = JSON.parse(echo.body);
    assert.equal(echoed.authPresent, true);
    assert.equal(echoed.authIsServerToken, true);
    assert.equal(echoed.authIsClientSecret, false);
    assert.equal(echoed.cookie, null);
    assert.equal(echoed.customClient, null);
    // Origin клиента не проксируется: до upstream доходит только чистый
    // набор заголовков сервера.
    assert.equal(echoed.origin, null);
    assert.deepEqual(echoed.body, { hello: 'world' });
    ok('прокси: Bearer от сервера; auth/cookie/чужие заголовки клиента не проксируются');

    // 9. x-director-idempotency: запрос и ответ.
    const idem = track(
      await request(port, {
        method: 'POST',
        path: '/v1/echo',
        headers: { Origin: ownOrigin, 'content-type': 'application/json', 'x-director-idempotency': 'content' },
        body: JSON.stringify({ idem: true }),
      }),
    );
    assert.equal(idem.status, 200);
    assert.equal(JSON.parse(idem.body).idem, 'content');
    assert.equal(idem.headers['x-director-idempotency'], 'content');
    ok('прокси: x-director-idempotency проксируется в обе стороны');

    // 10. /v1/admin не проксируется (включая percent-кодированные формы).
    for (const adminPath of ['/v1/admin', '/v1/admin/drain-snapshot', '/v1/%61dmin/drain-snapshot', '/v1/admin/']) {
      const response = track(await request(port, { path: adminPath }));
      assert.equal(response.status, 403, `${adminPath} должен отклоняться`);
      assert.equal(JSON.parse(response.body).code, 'ADMIN_ROUTE_FORBIDDEN');
    }
    assert.ok(!mock.seen.some((entry) => decodeURIComponent(entry.path).startsWith('/v1/admin')), 'admin не должен доходить до upstream');
    ok('прокси: /v1/admin запрещён и до upstream не доходит');

    // 11. /health /ready /metrics проксируются.
    const health = track(await request(port, { path: '/health' }));
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });
    const ready = track(await request(port, { path: '/ready' }));
    assert.equal(ready.status, 200);
    const metrics = track(await request(port, { path: '/metrics' }));
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers['content-type'], /^text\/plain/);
    assert.ok(metrics.body.includes('director_smoke_metric'));
    ok('прокси: /health /ready /metrics статус и тело проходят');

    // 12. Range для media.
    const full = track(await request(port, { path: '/v1/media/sample.mp4' }));
    assert.equal(full.status, 200);
    assert.equal(full.body.length, 100);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    const partial = track(await request(port, { path: '/v1/media/sample.mp4', headers: { Range: 'bytes=10-19' } }));
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], 'bytes 10-19/100');
    assert.equal(partial.body, full.body.slice(10, 20));
    const suffix = track(await request(port, { path: '/v1/media/sample.mp4', headers: { Range: 'bytes=-5' } }));
    assert.equal(suffix.status, 206);
    assert.equal(suffix.body, full.body.slice(95));
    ok('прокси: Range media 206/Content-Range корректны');

    // 13. Потоковая выдача (прогресс): первый чанк не ждёт окончания ответа.
    const streamStart = Date.now();
    const streamResponse = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/v1/stream' }, (res) => {
        const arrivals = [];
        res.on('data', (chunk) => arrivals.push({ at: Date.now() - streamStart, text: chunk.toString('utf8') }));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, arrivals }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(streamResponse.status, 200);
    assert.match(streamResponse.headers['content-type'], /text\/event-stream/);
    assert.equal(streamResponse.arrivals.length, 2);
    assert.ok(streamResponse.arrivals[0].text.includes('chunk-1'));
    assert.ok(streamResponse.arrivals[1].text.includes('chunk-2'));
    assert.ok(streamResponse.arrivals[0].at < 150, `первый чанк запоздал: ${streamResponse.arrivals[0].at} мс (буферизация?)`);
    ok('прокси: потоковая выдача без буферизации (прогресс)');

    // 14. Redirect не уводит на чужой адрес.
    const redirect = track(await request(port, { path: '/v1/redirect' }));
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, '/steal');
    assert.ok(!String(redirect.headers.location).includes('evil.example.com'));
    ok('прокси: Location редиректа очищен до того же пути');

    // 15. Токен и CORS нигде не утекают.
    for (const response of allResponses) {
      assert.ok(!String(response.body).includes(TEST_TOKEN), `токен в теле ответа (${response.label})`);
      for (const [name, value] of Object.entries(response.headers)) {
        assert.ok(!String(value).includes(TEST_TOKEN), `токен в заголовке ${name}`);
        assert.notEqual(name.toLowerCase(), 'access-control-allow-origin', 'CORS-заголовок не допускается');
      }
      assert.equal(response.headers.authorization, undefined);
    }
    ok('безопасность: токен не утекает, CORS-заголовков нет');

    // 16. CLI: без токена не стартует (fail-closed), со стартом слушает и
    // корректно останавливается.
    const cliEnvNoToken = { ...process.env };
    delete cliEnvNoToken.QWEN_API_TOKEN;
    const cliNoToken = spawn(process.execPath, [SERVER_SCRIPT], { env: cliEnvNoToken, stdio: ['ignore', 'pipe', 'pipe'] });
    const noTokenResult = await new Promise((resolve) => {
      let stderr = '';
      cliNoToken.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      cliNoToken.on('exit', (code) => resolve({ code, stderr }));
    });
    assert.notEqual(noTokenResult.code, 0);
    assert.match(noTokenResult.stderr, /QWEN_API_TOKEN_REQUIRED/);
    ok('CLI: без QWEN_API_TOKEN не слушает (exit != 0)');

    const cliPort = await getFreePort();
    const cli = spawn(process.execPath, [SERVER_SCRIPT], {
      env: { ...process.env, QWEN_API_TOKEN: TEST_TOKEN, QWEN_WEB_PORT: String(cliPort), QWEN_API_URL: mock.url },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let cliStdout = '';
    cli.stdout.on('data', (chunk) => {
      cliStdout += chunk.toString('utf8');
    });
    const listeningDeadline = Date.now() + 5000;
    while (!cliStdout.includes('WEB_LOCAL_LISTENING')) {
      if (Date.now() > listeningDeadline) throw new Error('CLI не начал слушать за 5 секунд');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const cliHealth = track(await request(cliPort, { path: '/health' }));
    assert.equal(cliHealth.status, 200);
    const cliIndex = track(await request(cliPort, { path: '/' }));
    assert.equal(cliIndex.status, 200);
    assert.equal(cliIndex.headers['cache-control'], 'no-store');
    const cliExited = new Promise((resolve) => cli.on('exit', (code) => resolve(code)));
    cli.kill('SIGTERM');
    const cliCode = await cliExited;
    assert.equal(cliCode, 0);
    assert.ok(cliStdout.includes('WEB_LOCAL_STOPPING'));
    ok('CLI: старт с env-токеном, прокси /health, штатная остановка');
  } finally {
    await app.close();
    mock.server.close();
    // Удаляем только временные фикстуры, созданные этим прогоном.
    await fsp.rm(fixtures.base, { recursive: true, force: true });
  }

  console.log(`OK: ${passed} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});