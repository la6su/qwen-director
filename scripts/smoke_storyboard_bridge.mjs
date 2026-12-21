/**
 * маршрутный smoke /v1/storyboard/* через app.inject.
 *
 * Окружение запуска (пути только здесь, не в коде):
 *   QWEN_STORYBOARD_ROOT=… QWEN_STORYBOARD_PYTHON=… \
 *   node --import tsx scripts/smoke_storyboard_bridge.mjs
 *
 * Покрывает: авторизацию, статус, создание доски (пример/чистая/свое PNG),
 * связку board↔projectId, ревизии и конфликты 409, inputHash/stale,
 * ручные шоты и правки, структурированный prompt (basis), кроп/ассеты и
 * безопасную выдачу изображения, detail-reference, director-link, approve и
 * защиту утверждённой доски от анализа, операции/отмену, probe/analyze без
 * сервера модели (понятный 502), save-plan/версии, экспорт, отказы формата,
 * traversal-идентификаторы и отсутствие settings/путей/секретов в ответах.
 * По умолчанию работает БЕЗ БД: QWEN_STORAGE=memory, DATABASE_URL удалён до
 * импорта, каталог проектов — подстановка методов прототипа
 * InMemoryAttemptRepository (те же app.inject и реальная авторизация).
 * Без облака, LLM, GPU и ComfyUI; данные — во временном каталоге.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createServer } from 'node:net';

const ROOT = process.env.QWEN_STORYBOARD_ROOT ?? '';
const PYTHON = process.env.QWEN_STORYBOARD_PYTHON ?? '';
if (!ROOT || !PYTHON) {
  console.error('QWEN_STORYBOARD_ROOT и QWEN_STORYBOARD_PYTHON обязательны в окружении запуска.');
  process.exit(2);
}
const DATA_DIR = mkdtempSync(join(tmpdir(), 'storyboard-routes-smoke-'));

/** Заведомо закрытый loopback-порт: дым не должен трогать живые сервисы. */
const deadPort = await new Promise((done, fail) => {
  const server = createServer();
  server.once('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

process.env.QWEN_API_TOKEN = 'smoke-token';
process.env.QWEN_STORYBOARD_ENABLED = '1';
process.env.QWEN_STORYBOARD_ROOT = ROOT;
process.env.QWEN_STORYBOARD_PYTHON = PYTHON;
process.env.QWEN_STORYBOARD_DATA = DATA_DIR;
process.env.QWEN_STORYBOARD_URL = `http://127.0.0.1:${deadPort}/v1`;
process.env.QWEN_STORYBOARD_MODEL = 'smoke-model';
process.env.QWEN_STORYBOARD_MAX_IMAGE_BYTES = '4096';
process.env.QWEN_LOG_LEVEL = 'error';

// ГАРАНТИРОВАННО память: дым по умолчанию не требует PostgreSQL; DATABASE_URL
// убираем из окружения процесса ДО импорта приложения (фабрика хранилища).
process.env.QWEN_STORAGE = 'memory';
delete process.env.DATABASE_URL;

// Подставной каталог проектов: у InMemoryAttemptRepository нет методов
// проектов. Подменяем ТОЛЬКО методы прототипа ДО импорта приложения — тогда
// работают те же инъекции Fastify (app.inject) и реальная Bearer-авторизация;
// исходники приложения не меняются.
const { randomUUID } = await import('node:crypto');
const { InMemoryAttemptRepository } = await import('../apps/api/src/repository.ts');
const smokeProjects = new Map();
InMemoryAttemptRepository.prototype.createProject = async function createProject(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new Error('INVALID_PROJECT_NAME');
  const project = { id: randomUUID(), name: trimmed, created_at: new Date().toISOString() };
  smokeProjects.set(project.id, project);
  return structuredClone(project);
};
InMemoryAttemptRepository.prototype.getProject = async function getProject(projectId) {
  const project = smokeProjects.get(String(projectId));
  return project ? structuredClone(project) : null;
};
InMemoryAttemptRepository.prototype.listProjects = async function listProjects() {
  return [...smokeProjects.values()].map((project) => structuredClone(project));
};

const { app } = await import('../apps/api/src/index.ts');
const { loadStoryboardConfig, validateLoopbackBaseUrl, STORYBOARD_MAX_PIXELS } = await import('../apps/api/src/storyboard-config.ts');
const { inspectImage, computeInputHash } = await import('../apps/api/src/storyboard-routes.ts');

let checks = 0;
const check = (condition, label) => {
  checks += 1;
  if (!condition) throw new Error(`FAILED: ${label}`);
  console.log(`  ok: ${label}`);
};

const auth = { authorization: 'Bearer smoke-token' };
const request = (method, url, payload, headers = auth) => app.inject({ method, url, payload, headers });

/** Мини-PNG без зависимостей: сигнатура + IHDR + IDAT + IEND. */
function makePng(width, height) {
  const crcTable = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (tag, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(width * 3, 0x40)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

try {
  console.log('[1] чистые функции конфигурации и инспекции изображений');
  const disabled = loadStoryboardConfig({});
  check(!disabled.config && disabled.issues.length === 0, 'выключено — конфиг не требуется');
  const badUrl = validateLoopbackBaseUrl('http://192.0.2.1:8080/v1');
  check(badUrl.issue === 'BASE_URL_NOT_LOOPBACK', 'чужой host отклоняется');
  check(validateLoopbackBaseUrl('https://127.0.0.1:8080/v1').issue === 'BASE_URL_NOT_LOOPBACK', 'https отклоняется');
  check(validateLoopbackBaseUrl('http://user@127.0.0.1:8080/v1').issue === 'BASE_URL_NOT_LOOPBACK', 'учётные данные отклоняются');
  check(validateLoopbackBaseUrl('http://127.0.0.1:8080/v1').url !== undefined, 'loopback /v1 принимается');
  check(validateLoopbackBaseUrl('http://127.0.0.1:9999').url !== undefined, 'loopback без пути принимается');
  const issues = loadStoryboardConfig({ QWEN_STORYBOARD_ENABLED: 'true', QWEN_STORYBOARD_ROOT: '/no-such-root-xyz', QWEN_STORYBOARD_PYTHON: '/no-such-python-xyz' });
  check(issues.issues.includes('ROOT_MISSING') && issues.issues.includes('PYTHON_MISSING'), 'отсутствующие пути — коды проблем');
  check(inspectImage('не base64!', 4096, STORYBOARD_MAX_PIXELS).code === 'SB_IMAGE_NOT_BASE64', 'мусорный base64 отклоняется');
  check(inspectImage('A'.repeat(400), 128, STORYBOARD_MAX_PIXELS).code === 'SB_IMAGE_TOO_LARGE', 'превышение байт-лимита');
  const bombIhdr = Buffer.alloc(25);
  bombIhdr.writeUInt32BE(13, 0);
  bombIhdr.write('IHDR', 4, 'ascii');
  bombIhdr.writeUInt32BE(100000, 8);
  bombIhdr.writeUInt32BE(100000, 12);
  const bomb = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), bombIhdr]);
  check(inspectImage(bomb.toString('base64'), 4096, STORYBOARD_MAX_PIXELS).code === 'SB_IMAGE_PIXEL_LIMIT', 'decompression bomb отклоняется');
  const smallPng = makePng(16, 16);
  const pngInspected = inspectImage(smallPng.toString('base64'), 4096, STORYBOARD_MAX_PIXELS);
  check(pngInspected.ext === 'png' && pngInspected.width === 16 && pngInspected.height === 16, 'PNG-размеры прочитаны');
  const jpegLike = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08]),
    Buffer.from([0x00, 0x40, 0x00, 0x20, 0x03, 0x01, 0x11, 0x01, 0x22, 0x01, 0x33]),
  ]);
  const jpegInspected = inspectImage(jpegLike.toString('base64'), 4096, STORYBOARD_MAX_PIXELS);
  check(jpegInspected.ext === 'jpg' && jpegInspected.width === 32 && jpegInspected.height === 64, 'JPEG-размеры прочитаны');
  const hashA = computeInputHash({ revision: 1, shots: [{ id: 'SH001', duration_s: 3 }], assets: [] }, {});
  const hashB = computeInputHash({ revision: 2, shots: [{ id: 'SH001', duration_s: 3 }], assets: [] }, {});
  check(hashA !== hashB && hashA.length === 64, 'inputHash чувствителен к ревизии');

  console.log('[2] авторизация и статус');
  const unauthorized = await request('GET', '/v1/storyboard/status', undefined, {});
  check(unauthorized.statusCode === 401, 'без токена — 401');
  const status = await request('GET', '/v1/storyboard/status');
  check(status.statusCode === 200 && status.json().enabled === true, 'статус: включено');
  check(status.json().configured.baseUrl === true && status.json().configured.model === true, 'конфигурация — флаги');
  const statusText = JSON.stringify(status.json());
  check(!statusText.includes(ROOT) && !statusText.includes(DATA_DIR), 'статус без путей');

  console.log('[3] создание доски: пример, чистая, своя картинка');
  const projectA = await request('POST', '/v1/projects', { name: 'Storyboard Smoke A' });
  const projectB = await request('POST', '/v1/projects', { name: 'Storyboard Smoke B' });
  check(projectA.statusCode === 201 && projectB.statusCode === 201, 'проекты Director созданы');
  const projectId = projectA.json().id;
  const otherProjectId = projectB.json().id;
  const created = await request('POST', '/v1/storyboard/boards', { projectId, source: 'example' });
  check(created.statusCode === 201 && /^[0-9a-f]{32}$/.test(created.json().boardId), 'пример «The Next Stop» создан');
  const boardId = created.json().boardId;
  const blank = await request('POST', '/v1/storyboard/boards', { projectId, source: 'blank', title: 'Чистый план', width: 640, height: 352 });
  check(blank.statusCode === 201, 'чистая доска создана');
  const blankId = blank.json().boardId;
  const badProject = await request('POST', '/v1/storyboard/boards', { projectId: 'не-uuid', source: 'blank' });
  check(badProject.statusCode === 400, 'projectId вне формата — 400');
  const badSource = await request('POST', '/v1/storyboard/boards', { projectId, source: 'teleport' });
  check(badSource.statusCode === 400, 'неизвестный источник — 400');
  const badImage = await request('POST', '/v1/storyboard/boards', { projectId, source: 'image', image: { contentBase64: Buffer.from('definitely not an image').toString('base64') } });
  check(badImage.statusCode === 400 && badImage.json().code === 'SB_IMAGE_INVALID', 'чужие байты вместо PNG/JPEG — 400');
  const ownImage = makePng(64, 48);
  const own = await request('POST', '/v1/storyboard/boards', {
    projectId: otherProjectId, source: 'image', title: 'Своя доска',
    image: { contentBase64: ownImage.toString('base64'), name: 'board.png' },
  });
  check(own.statusCode === 201 && own.json().source.width === 64, 'доска из своего PNG/JPEG создана');
  const list = await request('GET', `/v1/storyboard/boards?projectId=${projectId}`);
  check(list.statusCode === 200 && list.json().boards.length === 2, 'список досок проекта');
  check(list.json().boards.every((board) => board.projectId === projectId), 'каждая доска привязана к projectId');

  console.log('[4] GET доски: ревизия, inputHash, отсутствие settings/путей');
  const board = await request('GET', `/v1/storyboard/boards/${boardId}`);
  check(board.statusCode === 200, 'доска получена');
  check(typeof board.json().revision === 'number' && /^[0-9a-f]{64}$/.test(board.json().inputHash), 'revision + inputHash');
  const boardText = JSON.stringify(board.json());
  check(!boardText.includes('"settings"') && !boardText.includes('base_url') && !boardText.includes('"image"'), 'нет settings/URL/путей ассетов');
  check(!boardText.includes(ROOT) && !boardText.includes(DATA_DIR) && !boardText.includes(tmpdir()), 'нет абсолютных путей');
  const traversal = await request('GET', '/v1/storyboard/boards/not-a-valid-id');
  check(traversal.statusCode === 400, 'мусорный boardId — 400');
  const unknown = await request('GET', `/v1/storyboard/boards/${'0'.repeat(32)}`);
  check(unknown.statusCode === 404, 'чужой 32-hex boardId — 404');

  console.log('[5] PATCH доски и конфликт ревизий');
  const patched = await request('PATCH', `/v1/storyboard/boards/${boardId}`, { changes: { title: 'The Next Stop (правка)' }, expectedRevision: board.json().revision });
  check(patched.statusCode === 200 && patched.json().title === 'The Next Stop (правка)', 'заголовок обновлён');
  const stale = await request('PATCH', `/v1/storyboard/boards/${boardId}`, { changes: { title: 'Старое' }, expectedRevision: board.json().revision });
  check(stale.statusCode === 409 && stale.json().code === 'SB_REVISION_CONFLICT', 'устаревшая ревизия — 409');

  console.log('[6] ручные шоты, правки, конфликты');
  const shot = await request('POST', `/v1/storyboard/boards/${blankId}/shots`, {
    shot: { title: 'Появление', durationSeconds: 3, framing: 'wide', camera: 'fixed', action: 'Герой входит.', sound: 'Тишина.' },
  });
  check(shot.statusCode === 201 && shot.json().shotId === 'SH001', 'ручной шот SH001');
  check(typeof shot.json().inputHash === 'string', 'шот вернул inputHash');
  const edited = await request('PATCH', `/v1/storyboard/boards/${blankId}/shots/SH001`, { changes: { durationSeconds: 4 }, expectedRevision: shot.json().revision });
  check(edited.statusCode === 200 && edited.json().shot.duration_s === 4, 'длительность шота изменена');
  const staleShot = await request('PATCH', `/v1/storyboard/boards/${blankId}/shots/SH001`, { changes: { title: 'Старое' }, expectedRevision: shot.json().revision });
  check(staleShot.statusCode === 409, 'устаревшая ревизия шота — 409');
  const badShot = await request('POST', `/v1/storyboard/boards/${blankId}/shots`, { shot: { durationSeconds: -2 } });
  check(badShot.statusCode === 400, 'отрицательная длительность — 400');

  console.log('[7] структурированный prompt: basis, конфликт, готовность');
  const fresh = await request('GET', `/v1/storyboard/boards/${blankId}`);
  const basis = fresh.json().basisByShot.SH001;
  check(typeof basis === 'string' && basis.length === 64, 'basis шота доступен из ответа');
  const sections = {
    subject_definitions: 'Герой в тёмной куртке.',
    summary: 'Тишина.',
    retention_analysis: 'Сохранить силуэт.',
    detailed_description: '[Shot 1: 0-4 seconds] Камера неподвижна; герой входит.',
    overall_soundscape: 'No dialogue. Тишина.',
    non_diegetic_music: 'N/A',
  };
  const prompt = await request('POST', `/v1/storyboard/boards/${blankId}/prompt`, { shotId: 'SH001', sections, expectedBasis: basis });
  check(prompt.statusCode === 200 && prompt.json().promptReady === true, 'промпт записан, готов к генерации');
  const staleBasis = await request('POST', `/v1/storyboard/boards/${blankId}/prompt`, { shotId: 'SH001', sections, expectedBasis: '0'.repeat(64) });
  check(staleBasis.statusCode === 409 && staleBasis.json().code === 'SB_BASIS_CONFLICT', 'устаревший basis — 409');
  const badSections = { ...sections };
  delete badSections.summary;
  const badSectionPayload = await request('POST', `/v1/storyboard/boards/${blankId}/prompt`, { shotId: 'SH001', sections: badSections, expectedBasis: basis });
  check(badSectionPayload.statusCode === 400, 'неполкие секции — 400');

  console.log('[8] ассеты: кроп, безопасная выдача, detail-reference, director-link');
  const crop = await request('POST', `/v1/storyboard/boards/${boardId}/assets`, { box: [10, 10, 200, 180], name: 'Персонаж', role: 'character' });
  check(crop.statusCode === 201, 'кроп создан');
  const assetId = crop.json().asset.id;
  const media = await request('GET', `/v1/storyboard/boards/${boardId}/assets/${assetId}`);
  check(media.statusCode === 200 && media.headers['content-type'] === 'image/png', 'ассет отдан как PNG');
  check((media.rawPayload?.length ?? 0) > 100, 'тело ассета непустое');
  const missingAsset = await request('GET', `/v1/storyboard/boards/${boardId}/assets/${'0'.repeat(32)}`);
  check(missingAsset.statusCode === 404, 'несуществующий ассет — 404');
  const badDetail = await request('POST', `/v1/storyboard/boards/${blankId}/shots/SH001/detail-reference`, { image: { contentBase64: '@@@' }, role: 'prop' });
  check(badDetail.statusCode === 400, 'битый base64 detail-reference — 400');
  const detail = makePng(32, 32);
  const detailOk = await request('POST', `/v1/storyboard/boards/${blankId}/shots/SH001/detail-reference`, { image: { contentBase64: detail.toString('base64') }, name: 'Деталь', role: 'prop' });
  check(detailOk.statusCode === 201 && detailOk.json().asset.parent_id === 'external_reference', 'detail-reference импортирован');
  const oversized = makePng(200, 200);
  const bigBuffer = Buffer.concat([oversized, Buffer.alloc(5000, 7)]);
  const tooBig = await request('POST', `/v1/storyboard/boards/${blankId}/shots/SH001/detail-reference`, { image: { contentBase64: bigBuffer.toString('base64') }, role: 'prop' });
  check(tooBig.statusCode === 400 && tooBig.json().code === 'SB_IMAGE_TOO_LARGE', 'превышение лимита изображения — 400');
  const link = await request('POST', `/v1/storyboard/boards/${blankId}/director-link`, {
    shotKey: 'SH001', directorShotId: '718b1d16-3333-4444-8444-123456789abc', directorJobId: null,
  });
  check(link.statusCode === 200 && link.json().directorLinks.SH001?.shotId === '718b1d16-3333-4444-8444-123456789abc', 'связь шота с Director');
  const badLink = await request('POST', `/v1/storyboard/boards/${blankId}/director-link`, { shotKey: 'SH001', directorShotId: 'не-uuid' });
  check(badLink.statusCode === 400, 'битая ссылка Director — 400');

  console.log('[9] утверждение доски и защита от перезаписи анализом');
  const approved = await request('POST', `/v1/storyboard/boards/${blankId}/approve`, { approved: true });
  check(approved.statusCode === 200 && approved.json().approved === true, 'доска утверждена');
  const guarded = await request('POST', `/v1/storyboard/boards/${blankId}/analyse`, {});
  check(guarded.statusCode === 409 && guarded.json().code === 'BOARD_APPROVED_CONFIRM_REQUIRED', 'утверждённая доска: анализ без явного действия — 409');
  const unapproved = await request('POST', `/v1/storyboard/boards/${blankId}/approve`, { approved: false });
  check(unapproved.statusCode === 200, 'снятие утверждения');

  console.log('[10] операции: analyse без сервера модели, отмена, 404');
  const analyseRun = await request('POST', `/v1/storyboard/boards/${blankId}/analyse`, {});
  check(analyseRun.statusCode === 202 && analyseRun.json().operationId, 'анализ запущен как операция (202)');
  const cancelled = await request('POST', `/v1/storyboard/operations/${analyseRun.json().operationId}/cancel`);
  check(cancelled.statusCode === 200 || cancelled.statusCode === 409, 'отмена принята (или операция уже терминальна)');
  let operationState = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const polled = await request('GET', `/v1/storyboard/operations/${analyseRun.json().operationId}`);
    operationState = polled.json().state;
    if (!['queued', 'running'].includes(operationState)) break;
    await new Promise((done) => setTimeout(done, 250));
  }
  check(['cancelled', 'failed', 'timed_out'].includes(String(operationState)), `операция достигла терминального состояния (${operationState})`);
  const missingOperation = await request('GET', '/v1/storyboard/operations/нет-такой');
  check(missingOperation.statusCode === 404, 'чужая операция — 404');
  const probe = await request('POST', `/v1/storyboard/boards/${boardId}/probe`);
  check(probe.statusCode === 502 && probe.json().code === 'SB_LLM_UNAVAILABLE', 'probe без сервера модели — 502 SB_LLM_UNAVAILABLE');

  console.log('[11] save-plan, версии, экспорт, сборка');
  const savePlan = await request('POST', `/v1/storyboard/boards/${blankId}/save-plan`, {
    extraction: {
      project: { title: 'Чистый план' }, cast: [{ name: 'Герой' }], scene: { name: 'Двор' }, props: [],
      camera_audit: { '1': 'Камера неподвижна.' }, continuity: {},
      shots: [{ number: 1, start_s: 0, end_s: 4, framing: 'wide', camera: 'fixed', action: 'Герой входит.', dialogue: '', sound: 'Тишина.' }],
    },
    bindings: { '1': [detailOk.json().asset.id] },
  });
  check(savePlan.statusCode === 200 && savePlan.json().shotCount === 1, 'ручной план сохранён');
  const versions = await request('GET', `/v1/storyboard/boards/${blankId}/versions`);
  check(versions.statusCode === 200 && Array.isArray(versions.json().revisions) && versions.json().revisions.length >= 1, 'версии плана');
  const exported = await request('GET', `/v1/storyboard/boards/${blankId}/export`);
  check(exported.statusCode === 200 && exported.json().shots?.length >= 1, 'экспорт плана');
  const assemble = await request('POST', `/v1/storyboard/boards/${blankId}/assemble`, {});
  check(assemble.statusCode === 400, 'сборка без завершённых тейков — отказ');
  const film = await request('GET', `/v1/storyboard/boards/${blankId}/assembly/film`);
  check(film.statusCode === 404, 'плёнки ещё нет — 404');

  console.log('[12] итоговая проверка утечек');
  const finalBoard = await request('GET', `/v1/storyboard/boards/${boardId}`);
  const finalText = JSON.stringify(finalBoard.json());
  check(!finalText.includes('"settings"') && !finalText.includes('owner_pid') && !finalText.includes(ROOT), 'финальный ответ без settings/путей/секретов');

  await app.close();
  console.log(`OK: storyboard routes smoke — ${checks} проверок`);
} catch (error) {
  try { await app.close(); } catch { /* уже закрыто */ }
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(DATA_DIR, { recursive: true, force: true });
}
