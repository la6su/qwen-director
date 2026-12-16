#!/usr/bin/env node
/**
 * (продолжение): локальный производственный сервер UI для доступа с Mac.
 *
 * Собирает apps/web/dist (production build) и отдаёт его через Node http без
 * зависимостей, только на loopback 127.0.0.1 (по умолчанию порт 14173).
 * Доступ с Mac предполагается через уже настроенный SSH-туннель
 * (ssh -L 14173:127.0.0.1:14173 <ваш-локальный-хост>), поэтому браузер видит
 * http://127.0.0.1:14173 и секретов на клиенте нет.
 *
 * Поведение:
 * - API-цель зафиксирована: http://127.0.0.1:4310 (переопределение только
 *   через QWEN_API_URL и только на loopback-хост).
 * - Сервер сам добавляет `Authorization: Bearer <QWEN_API_TOKEN>` только к
 *   проксируемым API-запросам; токен никогда не отдаётся клиенту и не
 *   логируется. Без QWEN_API_TOKEN сервер не слушает (fail-closed).
 * - Статика (GET/HEAD): только внутри realpath apps/web/dist, без обхода
 *   каталогов и без симлинков; правильный MIME; index.html — no-store;
 *   same-origin CORP, frame deny, без CORS-заголовков.
 * - Прокси (/v1/..., /health, /ready, /metrics): потоковая передача ответа,
 *   Range для media, статус, Content-Type, x-director-idempotency; заголовки
 *   клиента (auth/cookies/произвольные) не проксируются; /v1/admin запрещён.
 * - Отклоняются: неожиданный Host, чужой Origin, cross-site Sec-Fetch-Site;
 *   мутации требуют точный Origin своего Host.
 *
 * Factory `createDirectorWebLocalServer` экспортируется для тестов с
 * инъекцией локальных портов (см. scripts/smoke_director_web_local.mjs).
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const DEFAULT_WEB_HOST = '127.0.0.1';
export const DEFAULT_WEB_PORT = 14173;
export const DEFAULT_API_URL = 'http://127.0.0.1:4310';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1']);
const PROXY_EXACT_PATHS = new Set(['/health', '/ready', '/metrics']);
const UPSTREAM_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
  'x-director-idempotency',
  'content-disposition',
  'retry-after',
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

function securityHeaders() {
  return {
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'content-security-policy': "frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
}

function sendJson(res, status, code, extraHeaders = {}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...securityHeaders(),
    ...extraHeaders,
  };
  const body = JSON.stringify({ code });
  res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/** Разбор одиночного Range `bytes=start-end` / `bytes=-suffix` / `bytes=start-`. */
function parseSingleRange(spec, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(end) || end < start) return 'invalid';
    end = Math.min(end, size - 1);
  }
  if (size === 0 || start >= size) return 'unsatisfiable';
  return { start, end };
}

function isLoopbackHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Factory локального UI-сервера. Для тестов допускаются инъекции:
 * distDir, host, port (0 = случайный), upstreamUrl (только loopback), token.
 * Бросает синхронно, если нет токена или цель/хост не loopback — сервер
 * в этом случае не создаётся и не слушает.
 */
export function createDirectorWebLocalServer(options = {}) {
  const {
    distDir = path.join(REPO_ROOT, 'apps', 'web', 'dist'),
    host = DEFAULT_WEB_HOST,
    port = DEFAULT_WEB_PORT,
    upstreamUrl = process.env.QWEN_API_URL || DEFAULT_API_URL,
    token = process.env.QWEN_API_TOKEN,
    log = () => {},
  } = options;

  if (typeof token !== 'string' || token.trim() === '') {
    throw new Error('QWEN_API_TOKEN_REQUIRED');
  }
  if (!LOOPBACK_HOSTNAMES.has(host)) throw new Error('WEB_HOST_MUST_BE_LOOPBACK');
  if (!isLoopbackHttpUrl(upstreamUrl)) throw new Error('WEB_UPSTREAM_MUST_BE_LOOPBACK_HTTP');
  const upstream = new URL(upstreamUrl);
  const upstreamPort = upstream.port === '' ? 80 : Number(upstream.port);

  let distReal;
  try {
    distReal = fs.realpathSync(distDir);
    if (!fs.statSync(distReal).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('WEB_DIST_NOT_FOUND');
  }

  let boundPort = Number(port);

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      log('WEB_LOCAL_REQUEST_ERROR', { code: error && error.code ? error.code : 'INTERNAL' });
      if (!res.headersSent) sendJson(res, 500, 'INTERNAL_ERROR');
      else res.destroy();
    });
  });

  function allowedHosts() {
    return [`${host}:${boundPort}`, `localhost:${boundPort}`];
  }

  function expectedOrigins() {
    return allowedHosts().map((h) => `http://${h}`);
  }

  async function handleRequest(req, res) {
    // 1. Host: только 127.0.0.1:<port> либо localhost:<port>.
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== 'string' || !allowedHosts().includes(hostHeader)) {
      return sendJson(res, 403, 'UNEXPECTED_HOST');
    }

    // 2. Origin: если присутствует — только свой (тот же хост и порт).
    const origin = req.headers.origin;
    if (origin !== undefined && !expectedOrigins().includes(origin)) {
      return sendJson(res, 403, 'FOREIGN_ORIGIN');
    }

    // 3. Sec-Fetch-Site: cross-site отклоняем.
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
      return sendJson(res, 403, 'CROSS_SITE_REQUEST');
    }

    // 4. Разбор цели запроса (origin-form или absolute-form).
    if (/[\u0000-\u001f\u007f\\]/.test(req.url)) return sendJson(res, 400, 'INVALID_REQUEST_TARGET');
    let url;
    try {
      url = new URL(req.url, 'http://local');
    } catch {
      return sendJson(res, 400, 'INVALID_REQUEST_TARGET');
    }
    const pathname = url.pathname;
    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      return sendJson(res, 400, 'INVALID_PATH_ENCODING');
    }
    if (/[\u0000-\u001f\u007f]/.test(decodedPathname)) return sendJson(res, 400, 'INVALID_PATH_ENCODING');

    const method = req.method;

    // 5. Админ-маршруты API не проксируются (включая percent-кодированные формы).
    if (decodedPathname === '/v1/admin' || decodedPathname.startsWith('/v1/admin/')) {
      return sendJson(res, 403, 'ADMIN_ROUTE_FORBIDDEN');
    }

    const isProxyRoute = pathname.startsWith('/v1/') || PROXY_EXACT_PATHS.has(pathname);
    if (isProxyRoute) {
      // Кодированные разделители внутри пути прокси-цели не допускаем.
      if (/%2f|%5c/i.test(pathname)) return sendJson(res, 400, 'INVALID_PATH_ENCODING');
      if (method === 'OPTIONS') return sendJson(res, 405, 'OPTIONS_NOT_ALLOWED');
      if (!['GET', 'HEAD'].includes(method)) {
        // Мутации — только с точным Origin своего Host (проверка выше уже
        // отклонила чужой; здесь требуется само наличие совпадающего Origin).
        if (typeof origin !== 'string' || !expectedOrigins().includes(origin)) {
          return sendJson(res, 403, 'MUTATION_ORIGIN_REQUIRED');
        }
      }
      return proxyToApi(req, res, url, method);
    }

    // 6. Всё остальное — статика из dist, только GET/HEAD.
    if (method === 'OPTIONS') return sendJson(res, 405, 'OPTIONS_NOT_ALLOWED');
    if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, 'METHOD_NOT_ALLOWED');
    return serveStatic(req, res, decodedPathname, method);
  }

  /**
   * Потоковый прокси к зафиксированному loopback API.
   * Наружу идут только выбранные заголовки; Authorization/Cookie/прочие
   * заголовки клиента никогда не пересылаются; токен добавляется сервером.
   */
  function proxyToApi(req, res, url, method) {
    const outHeaders = { authorization: `Bearer ${token}` };
    const contentType = req.headers['content-type'];
    if (typeof contentType === 'string') outHeaders['content-type'] = contentType;
    if (typeof req.headers.accept === 'string') outHeaders.accept = req.headers.accept;
    if (
      (method === 'GET' || method === 'HEAD') &&
      typeof req.headers.range === 'string' &&
      /^bytes=\d*-\d*$/.test(req.headers.range.trim())
    ) {
      outHeaders.range = req.headers.range.trim();
    }
    const idempotency = req.headers['x-director-idempotency'];
    if (
      typeof idempotency === 'string' &&
      idempotency.length <= 200 &&
      !/[\u0000-\u001f\u007f]/.test(idempotency)
    ) {
      outHeaders['x-director-idempotency'] = idempotency;
    }

    const targetPath = `${url.pathname}${url.search}`;
    const upstreamReq = http.request(
      {
        hostname: upstream.hostname,
        port: upstreamPort,
        path: targetPath,
        method,
        headers: outHeaders,
      },
      (upRes) => {
        const outHeaders = securityHeaders();
        for (const name of UPSTREAM_RESPONSE_HEADERS) {
          if (upRes.headers[name] !== undefined) outHeaders[name] = upRes.headers[name];
        }
        const status = upRes.statusCode;
        // Redirect'ы не даём увести браузер на чужой адрес: остаётся только
        // путь и query.
        if (status >= 300 && status < 400 && typeof upRes.headers.location === 'string') {
          outHeaders.location = upRes.headers.location;
          try {
            const loc = new URL(outHeaders.location, upstreamUrl);
            outHeaders.location = `${loc.pathname}${loc.search}`;
          } catch {
            delete outHeaders.location;
          }
        }
        res.writeHead(status, outHeaders);
        upRes.on('error', () => res.destroy());
        res.on('close', () => {
          if (!upRes.destroyed) upRes.destroy();
        });
        upRes.pipe(res);
      },
    );
    upstreamReq.on('error', (error) => {
      log('WEB_UPSTREAM_ERROR', { code: error && error.code ? error.code : 'UPSTREAM_ERROR' });
      if (!res.headersSent) sendJson(res, 502, 'UPSTREAM_UNAVAILABLE');
      else res.destroy();
    });
    if (req.readable) req.pipe(upstreamReq);
    else upstreamReq.end();
  }

  /** Статика: только внутри realpath dist, без обхода и симлинков. */
  async function serveStatic(req, res, decodedPathname, method) {
    const normalized = path.posix.normalize(decodedPathname);
    if (!normalized.startsWith('/')) return sendJson(res, 404, 'NOT_FOUND');
    const isRoot = normalized === '/';
    const relative = isRoot ? 'index.html' : normalized.replace(/^\//, '');
    const segments = relative.split('/').filter((segment) => segment.length > 0);
    if (segments.length === 0) return sendJson(res, 404, 'NOT_FOUND');

    const filePath = path.resolve(distReal, relative);
    if (filePath !== distReal && !filePath.startsWith(distReal + path.sep)) {
      return sendJson(res, 404, 'NOT_FOUND');
    }

    let stat;
    let current = distReal;
    try {
      for (let i = 0; i < segments.length; i += 1) {
        current = path.join(current, segments[i]);
        stat = await fsp.lstat(current);
        if (stat.isSymbolicLink()) return sendJson(res, 404, 'NOT_FOUND');
        if (i < segments.length - 1 && !stat.isDirectory()) return sendJson(res, 404, 'NOT_FOUND');
      }
      if (!stat || !stat.isFile()) return sendJson(res, 404, 'NOT_FOUND');
    } catch {
      return sendJson(res, 404, 'NOT_FOUND');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isIndex = isRoot;
    const etag = `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    const cacheControl = isIndex ? 'no-store' : 'public, max-age=3600';

    const ifNoneMatch = req.headers['if-none-match'];
    if (
      typeof ifNoneMatch === 'string' &&
      (ifNoneMatch === '*' ||
        ifNoneMatch
          .split(',')
          .map((value) => value.trim())
          .includes(etag))
    ) {
      res.writeHead(304, {
        ...securityHeaders(),
        etag,
        'last-modified': lastModified,
        'cache-control': cacheControl,
      });
      return res.end();
    }

    const size = stat.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const headers = {
      ...securityHeaders(),
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'cache-control': cacheControl,
      etag,
      'last-modified': lastModified,
    };
    const range = req.headers.range;
    if (typeof range === 'string' && /^bytes=\d*-\d*$/.test(range.trim())) {
      const parsed = parseSingleRange(range.trim(), size);
      if (parsed === 'invalid') {
        return sendJson(res, 400, 'INVALID_RANGE', { 'content-range': `bytes */${size}` });
      }
      if (parsed === 'unsatisfiable') {
        res.writeHead(416, { ...securityHeaders(), 'content-range': `bytes */${size}` });
        return res.end();
      }
      start = parsed.start;
      end = parsed.end;
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['content-length'] = String(end - start + 1);
    res.writeHead(status, headers);
    if (method === 'HEAD') return res.end();

    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => {
      log('WEB_LOCAL_STATIC_ERROR', { code: 'STATIC_READ_ERROR' });
      res.destroy();
    });
    stream.pipe(res);
  }

  const listen = () =>
    new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const address = server.address();
        boundPort = address.port;
        log('WEB_LOCAL_LISTENING', { host: address.address, port: address.port });
        resolve(address);
      });
    });

  const close = () =>
    new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    });

  return {
    server,
    listen,
    close,
    distDir: distReal,
    upstreamUrl: `http://${upstream.hostname}:${upstreamPort}`,
    get boundPort() {
      return boundPort;
    },
  };
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  (async () => {
    let stopping = false;
    const log = (event, fields = {}) => {
      const suffix = Object.entries(fields)
        .map(([key, value]) => ` ${key}=${value}`)
        .join('');
      process.stdout.write(`${event}${suffix}\n`);
    };
    try {
      const portRaw = process.env.QWEN_WEB_PORT;
      const port = portRaw === undefined ? DEFAULT_WEB_PORT : Number(portRaw);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WEB_PORT_INVALID');
      const app = createDirectorWebLocalServer({ port, log });
      await app.listen();
      const shutdown = (signal) => {
        if (stopping) return;
        stopping = true;
        log('WEB_LOCAL_STOPPING', { signal });
        app
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    } catch (error) {
      process.stderr.write(`${error && error.message ? error.message : 'WEB_LOCAL_START_FAILED'}\n`);
      process.exit(1);
    }
  })();
}