/**
 * Маршрутный smoke /v1/storyboard/boards/:boardId/prepare и
 * /v1/storyboard/boards/:boardId/shots/:shotId/import-take через app.inject
 * со STUB-UPSTREAM: реальный мост-процесс не запускается.
 *
 * Подмена — только прототипы/инъекции, исходники приложения не меняются:
 * - StoryboardBridgeClient.prototype.run → in-memory заглушка (get_board /
 *   read_asset / import_take), тот же паттерн, что в smoke_storyboard_bridge;
 * - StoryboardDirectorAdapter (очередь/каталог Director) — in-memory адаптер
 *   с записью вызовов;
 * - конфигурация маршрутов инжектируется через options.config (временный
 *   каталог досок), окружение QWEN_STORYBOARD_* не требуется.
 *
 * Покрыто: планирование серии (create-job/skip-existing/waiting-previous),
 * мутации каталога только для готовых планов, идемпотентность повтора,
 * правка секций при неизменном basis → НОВАЯ задача (не skip-existing),
 * два одновременных prepare с async-адаптером (не больше одной сцены и
 * одной задачи; индекс цел), связка board↔projectId,
 * stale/конфликты/невидимые шоты, 503 без Director,
 * проводка previous_shot при QWEN_STORYBOARD_MOTION=1 (видео-ссылка + граф
 * MotionContext), импорт тейка: принадлежность проекту, CAS-хеш, локальный
 * ffprobe, запись мосту, очистка временного каталога, ошибки контракта.
 * ГОНКА prepare × POST director-link под детерминированным барьером:
 * director-link в окне выполняющегося prepare (разные и одинаковые
 * shotKey, две доски в одном индексе) — оба подтверждённых результата
 * учтены, ответ 200 совпадает с итоговой записью; после исключения
 * (сбой внутри блокировки и исключение из-под блокировки) цепочка
 * доски не зависает.
 * СОГЛАСОВАННОСТЬ digest при ручном director-link (регрессия ошибки,
 * найденной после фикса гонки): явная смена directorJobId или
 * directorShotId инвалидирует digest авто-созданной задачи prepare —
 * следующий prepare НЕ skip-existing, а создаёт корректную новую задачу;
 * повтор без смены ссылки сохраняет идемпотентность.
 *
 * БЕЗ БД, сети, GPU, ComfyUI и LLM. ffmpeg/ffprobe нужны только для тестового
 * видео import-take (локальная генерация, без сети); без ffmpeg секция
 * import-take честно помечается пропущенной.
 */

import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let checks = 0;
const check = (label, fn) => { fn(); checks += 1; console.log(`  ok: ${label}`); };
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

// ——— фикстуры доски (stub-upstream) ———

const boardId = 'a1'.repeat(16); // 32-hex
const projectId = randomUUID();
const basis1 = 'b'.repeat(64);
const basis2 = 'c'.repeat(64);
const pngBytes = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('stub-png-body-for-routes-smoke'),
]);
const sections1 = {
  subject_definitions: 'Герой у окна.',
  summary: 'Короткая сцена.',
  retention_analysis: 'Удержание держится на свете.',
  detailed_description: '[Shot 1: 0-4 s] Камера медленно двигается; <Picture 1> слева, <Picture 2> справа.',
  overall_soundscape: 'Тихий гул города.',
  non_diegetic_music: 'Минималистичная нота.',
};
const sections2 = {
  subject_definitions: 'Тот же герой.',
  summary: 'Продолжение сцены.',
  retention_analysis: 'Продолжение удерживает ритм.',
  detailed_description: '[Shot 1: 0-4 s] Камера продолжает движение; <Picture 1> в кадре.',
  overall_soundscape: 'Гул продолжает нарастать.',
  non_diegetic_music: 'Та же нота.',
};
const boardProject = {
  revision: 3,
  shots: [
    {
      id: 'SH001', title: 'SH001', duration_s: 4, width: 960, height: 544,
      reference_asset_ids: ['r1', 'r2'], continuation: null,
      prompt: { sections: sections1, basis: basis1 },
    },
    {
      id: 'SH002', title: 'SH002', duration_s: 4, width: 960, height: 544,
      reference_asset_ids: ['r1'], continuation: { mode: 'previous_shot' },
      prompt: { sections: sections2, basis: basis2 },
    },
  ],
  assets: [
    { id: 'r1', name: 'r1.png', role: 'character', sha256: sha256Hex(pngBytes) },
    { id: 'r2', name: 'r2.png', role: 'scene', sha256: sha256Hex(pngBytes) },
  ],
};
const basisByShot = { SH001: basis1, SH002: basis2 };

// ——— stub Director (очередь/каталог) ———

const directorState = { scenes: [], shots: [], assets: [], attached: [], jobs: [] };
const projectVideoAssets = []; // артефакты проекта для проверки previous_shot/import-take
const videoBytesByKey = new Map();
const director = {
  getProject: async (id) => (id === projectId ? { name: 'Director', scenes: directorState.scenes } : null),
  createScene: async (_projectId, title) => {
    const scene = { sceneId: randomUUID(), title, shots: [] };
    directorState.scenes.push(scene);
    return scene;
  },
  createShot: async (sceneId, title, durationSeconds) => {
    const shot = { shotId: randomUUID(), title, durationSeconds };
    directorState.scenes.forEach((scene) => { if (scene.sceneId === sceneId) scene.shots.push(shot); });
    directorState.shots.push(shot);
    return shot;
  },
  importAsset: async (logicalName, bytes, sha, mimeType) => {
    const asset = { assetVersionId: randomUUID(), logicalName, bytes, sha, mimeType };
    directorState.assets.push(asset);
    return asset;
  },
  attachProjectAsset: async (...args) => { directorState.attached.push(args); },
  createDirectorJob: async (body) => {
    const job = { jobId: randomUUID(), state: 'awaiting_approval', replayed: false };
    directorState.jobs.push({ job, body });
    return job;
  },
  getJob: async (jobId) => directorState.jobs.find((item) => item.job.jobId === jobId)?.job ?? null,
  getAsset: async (assetVersionId) => {
    const imported = directorState.assets.find((asset) => asset.assetVersionId === assetVersionId);
    if (imported) return { id: imported.assetVersionId, mime_type: imported.mimeType, byte_size: imported.bytes.length, sha256: imported.sha, storage_key: `stub/${imported.assetVersionId}` };
    return projectVideoAssets.find((asset) => String(asset.id) === assetVersionId) ?? null;
  },
  listAssets: async () => [
    ...directorState.assets.map((asset) => ({ id: asset.assetVersionId })),
    ...projectVideoAssets.map((asset) => ({ id: String(asset.id) })),
  ],
  readAssetBytes: async (storageKey) => {
    const bytes = videoBytesByKey.get(String(storageKey));
    if (!bytes) throw new Error('STUB_BYTES_MISSING');
    return bytes;
  },
};

// ——— stub моста: подмена ТОЛЬКО прототипа до первого запроса ———

const bridgeCalls = [];
const bridgeTakeCalls = [];
const { StoryboardBridgeClient } = await import('../apps/api/src/storyboard-bridge.ts');
StoryboardBridgeClient.prototype.run = async function run(command, params) {
  bridgeCalls.push({ command, params });
  if (command === 'get_board') return { project: structuredClone(boardProject), basisByShot: { ...basisByShot } };
  if (command === 'read_asset') return { base64: pngBytes.toString('base64') };
  if (command === 'import_take') {
    bridgeTakeCalls.push(params);
    return { shotId: String(params.shotId), currentTake: { current: true, runId: String(params.sha256).slice(0, 12) } };
  }
  throw new Error(`STUB_UNEXPECTED_COMMAND ${command}`);
};

// ——— приложение: маршруты + инжектированная конфигурация ———

const { registerStoryboardRoutes, computeInputHash } = await import('../apps/api/src/storyboard-routes.ts');
const dataDir = mkdtempSync(join(tmpdir(), 'storyboard-prep-routes-'));
const indexPath = join(dataDir, 'index.json');
writeFileSync(indexPath, JSON.stringify({
  version: 1,
  boards: {
    [boardId]: {
      projectId, title: 'Smoke-доска', approved: false,
      directorLinks: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
  },
}, null, 2));
const syntheticConfig = {
  enabled: true,
  root: REPO_ROOT,
  python: process.execPath, // не используется: run заглушён
  dataDir,
  baseUrl: 'http://127.0.0.1:9/v1',
  model: 'smoke-model',
  apiKeyEnv: '',
  opTimeoutMs: 5_000,
  fastTimeoutMs: 5_000,
  maxImageBytes: 12 * 1024 * 1024,
  maxImagePixels: 40_000_000,
  bridgeScript: join(REPO_ROOT, 'scripts', 'storyboard_bridge.py'),
};
const buildApp = (extra = {}, configOverrides = {}) => {
  const app = Fastify({ logger: false });
  registerStoryboardRoutes(app, {
    config: { config: { ...syntheticConfig, ...configOverrides }, issues: [] },
    director,
    getProject: async (id) => (id === projectId ? { id } : null),
    ...extra,
  });
  return app;
};
const app = buildApp();
await app.ready();
let currentHash = computeInputHash(boardProject, basisByShot);
const readIndexFile = () => JSON.parse(readFileSync(indexPath, 'utf8'));
const inject = (method, url, payload) => app.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });

// ——— prepare: планирование и мутации каталога ———

const prepare = (body) => inject('post', `/v1/storyboard/boards/${boardId}/prepare`, { expectedInputHash: currentHash, ...body });

{
  delete process.env.QWEN_STORYBOARD_MOTION;
  const res = await prepare({});
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json();
  assert.equal(data.boardId, boardId);
  assert.equal(data.projectId, projectId);
  assert.equal(data.sceneTitle, `Раскадровка ${boardId.slice(0, 8)}`);
  assert.ok(data.sceneId);
  assert.equal(data.items.length, 2);
  const [first, second] = data.items;
  assert.equal(first.shotKey, 'SH001');
  assert.equal(first.state, 'awaiting_approval', 'готовый план → задача в очереди на утверждение');
  assert.ok(first.jobId);
  assert.equal(second.shotKey, 'SH002');
  assert.equal(second.state, 'waiting-previous');
  assert.match(String(second.reason), /QWEN_STORYBOARD_MOTION/, 'без флага previous_shot честно ждёт, причину задаёт API');
  assert.equal(second.jobId, null);
  // Мутации каталога — только для готового плана.
  assert.equal(directorState.scenes.length, 1, 'сцена одна, отдельная от текущих');
  assert.equal(directorState.scenes[0].title, data.sceneTitle);
  assert.equal(directorState.shots.length, 1, 'шот каталога только у готового плана');
  assert.equal(directorState.shots[0].title, 'SH001');
  assert.equal(directorState.assets.length, 2, 'референсы двух готовых планов импортированы');
  assert.ok(directorState.assets.every((asset) => asset.mimeType === 'image/png' && asset.sha === sha256Hex(pngBytes)));
  assert.equal(directorState.attached.length, 2, 'ассеты прикреплены к проекту доски');
  assert.ok(directorState.attached.every((args) => args[0] === projectId && args[2] === 'reference'));
  assert.equal(directorState.jobs.length, 1);
  const jobBody = directorState.jobs[0].body;
  assert.equal(jobBody.adapterId, 'comfyui');
  assert.equal(jobBody.projectId, projectId);
  assert.equal(jobBody.sceneId, data.sceneId);
  assert.equal(jobBody.storyboard.boardId, boardId);
  assert.equal(jobBody.storyboard.shotKey, 'SH001');
  assert.equal(jobBody.storyboard.basis, basis1);
  assert.equal(jobBody.storyboard.revision, 3);
  assert.deepEqual(Object.keys(jobBody.storyboard.sections).sort(), [
    'detailed_description', 'non_diegetic_music', 'overall_soundscape',
    'retention_analysis', 'subject_definitions', 'summary',
  ]);
  assert.equal(jobBody.width, 960); assert.equal(jobBody.height, 544);
  assert.equal(jobBody.length, 107, 'длина 4 s → 5+17n (96 кадров → 107)');
  assert.deepEqual(jobBody.workflowReferenceBindings.imageNodeIds, ['10', '11']);
  assert.equal(jobBody.references.length, 2);
  assert.ok(jobBody.references.every((reference) => reference.type === 'image' && reference.role === 'picture'));
  assert.ok(jobBody.references.every((reference) => directorState.assets.some((asset) => asset.assetVersionId === reference.assetVersionId)));
  assert.ok(jobBody.workflow['10'] && jobBody.workflow['11'], 'граф построен: референсы — LoadImage 10/11');
  assert.ok(!jobBody.workflow['40'], 'без previous_shot видео-цепочки нет');
  // Связка доски: directorLinks записаны в локальный индекс.
  const links = readIndexFile().boards[boardId].directorLinks;
  assert.equal(links.SH001.jobId, first.jobId);
  assert.ok(links.SH001.shotId && links.SH001.digest);
  assert.equal(links.SH002, undefined, 'ожидающий шот ссылок не плодит');
  console.log('  ok: prepare: готовый план → сцена/шот/референсы/задача awaiting_approval, ссылки записаны');
  checks += 1;
}

{
  // Повтор идемпотентен: тот же digest → skip-existing, мутации не дублируются.
  const before = { jobs: directorState.jobs.length, shots: directorState.shots.length, assets: directorState.assets.length, scenes: directorState.scenes.length };
  const res = await prepare({});
  assert.equal(res.statusCode, 200, res.body);
  const items = res.json().items;
  assert.equal(items[0].state, 'skip-existing', 'повтор не дублирует задачу');
  assert.equal(items[0].jobId, directorState.jobs[0].job.jobId);
  assert.equal(items[1].state, 'waiting-previous');
  assert.deepEqual(
    { jobs: directorState.jobs.length, shots: directorState.shots.length, assets: directorState.assets.length, scenes: directorState.scenes.length },
    before, 'повтор не создаёт сцену/шот/ассет/задачу',
  );
  console.log('  ok: prepare: повтор идемпотентен (skip-existing, без дублей каталога)');
  checks += 1;
}

{
  // Правка секций при НЕИЗМЕНЁННОМ basis: digest плана меняется →
  // обязательная НОВАЯ задача (не skip-existing, старая не переиспользуется);
  // повтор уже с новым digest — снова skip-existing.
  const before = { jobs: directorState.jobs.length, scenes: directorState.scenes.length, shots: directorState.shots.length };
  const oldJobId = directorState.jobs[0].job.jobId;
  const oldDigest = readIndexFile().boards[boardId].directorLinks.SH001.digest;
  boardProject.shots[0].prompt.sections = { ...sections1, summary: 'Обновлённая короткая сцена.' };
  currentHash = computeInputHash(boardProject, basisByShot);
  const res = await prepare({});
  assert.equal(res.statusCode, 200, res.body);
  const items = res.json().items;
  assert.equal(items[0].state, 'awaiting_approval', 'правка секций без смены basis — новая версия задачи, не skip-existing');
  assert.notEqual(items[0].jobId, oldJobId, 'создана новая задача; старая не переиспользуется');
  assert.equal(items[1].state, 'waiting-previous');
  // Сцена и шот каталога переиспользуются (по заголовку) — мусор не плодится.
  assert.equal(directorState.scenes.length, before.scenes, 'сцена переиспользована');
  assert.equal(directorState.shots.length, before.shots, 'шот каталога переиспользован');
  assert.equal(directorState.jobs.length, before.jobs + 1, 'ровно одна новая задача');
  const newJobBody = directorState.jobs[directorState.jobs.length - 1].body;
  assert.equal(newJobBody.storyboard.sections.summary, 'Обновлённая короткая сцена.', 'в задаче — новый текст секции');
  assert.equal(newJobBody.storyboard.basis, basis1, 'basis не менялся');
  // Ссылки индекса обновлены на новый jobId/digest.
  const links = readIndexFile().boards[boardId].directorLinks;
  assert.equal(links.SH001.jobId, items[0].jobId);
  assert.ok(links.SH001.digest && links.SH001.digest !== oldDigest, 'digest ссылки обновлён');

  // Повтор БЕЗ изменений: тот же новый digest → skip-existing, без дублей.
  const repeat = await prepare({});
  assert.equal(repeat.statusCode, 200, repeat.body);
  const repeatItems = repeat.json().items;
  assert.equal(repeatItems[0].state, 'skip-existing', 'повтор без изменений — skip-existing');
  assert.equal(repeatItems[0].jobId, items[0].jobId);
  assert.equal(directorState.jobs.length, before.jobs + 1, 'повтор не создал вторую задачу');
  assert.equal(directorState.scenes.length, before.scenes);
  console.log('  ok: prepare: правка секций при том же basis → новая задача; повтор без изменений → skip-existing');
  checks += 1;
}

{
  // Выборочная подготовка: shotIds дедуплицируются, неизвестный шот — 404.
  const res = await prepare({ shotIds: ['SH001', 'SH001'] });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().items.length, 1, 'дубль shotIds схлопывается');
  const unknown = await prepare({ shotIds: ['SH999'] });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().code, 'SB_NOT_FOUND');
  console.log('  ok: prepare: выбор шотов (дедупликация, неизвестный шот — 404)');
  checks += 1;
}

{
  // Stale-защита и привязка к проекту.
  const stale = await inject('post', `/v1/storyboard/boards/${boardId}/prepare`, { expectedInputHash: 'f'.repeat(64) });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, 'STALE_INPUT');
  const mismatch = await prepare({ projectId: randomUUID() });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.json().code, 'SB_PROJECT_MISMATCH');
  console.log('  ok: prepare: stale inputHash → 409, чужой projectId → 409 SB_PROJECT_MISMATCH');
  checks += 1;
}

{
  // Без Director очередь недоступна — честный 503, без мутаций.
  const noDirector = buildApp({ director: undefined });
  await noDirector.ready();
  const res = await noDirector.inject({ method: 'post', url: `/v1/storyboard/boards/${boardId}/prepare`, payload: { expectedInputHash: currentHash } });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, 'STORYBOARD_DIRECTOR_UNAVAILABLE');
  await noDirector.close();
  console.log('  ok: prepare: без Director — 503 STORYBOARD_DIRECTOR_UNAVAILABLE');
  checks += 1;
}

// ——— prepare: previous_shot при QWEN_STORYBOARD_MOTION=1 ———

{
  process.env.QWEN_STORYBOARD_MOTION = '1';
  const takeAvId = randomUUID();
  projectVideoAssets.push({
    id: takeAvId, mime_type: 'video/mp4', byte_size: 1024,
    sha256: 'd'.repeat(64), storage_key: 'stub/previous-take',
  });
  videoBytesByKey.set('stub/previous-take', Buffer.alloc(1024, 7));
  // Текущий тейк SH001: 4.5 s → 108 кадров ≥ хвоста 22; холст совпадает.
  boardProject.shots[0].currentTake = { current: true, assetVersionId: takeAvId, durationS: 4.5 };
  boardProject.shots[0].runs = [{ runId: 'run-1', selected: true, completed: true, hasOutput: true, width: 960, height: 544 }];
  const res = await prepare({});
  assert.equal(res.statusCode, 200, res.body);
  const items = res.json().items;
  assert.equal(items[0].state, 'skip-existing', 'SH001 без изменений — повтор не дублирует');
  assert.equal(items[1].state, 'awaiting_approval', 'SH002 получает задачу с проводкой previous_shot');
  const job = directorState.jobs[directorState.jobs.length - 1];
  const body = job.body;
  assert.equal(body.storyboard.shotKey, 'SH002');
  assert.equal(body.references.length, 2, 'картинка + видео предыдущего тейка');
  assert.deepEqual(body.references[1], { assetVersionId: takeAvId, filename: 'previous-take-run-1.mp4', type: 'video', role: 'video' });
  assert.ok(body.workflow['40'], 'LoadVideo предыдущего тейка');
  assert.equal(body.workflow['40'].class_type, 'LoadVideo');
  assert.ok(body.workflow['43'] && body.workflow['43'].class_type === 'MiniMaxH3MotionContext');
  assert.ok(body.workflow['44'] && body.workflow['44'].class_type === 'MiniMaxH3MotionContextTrim');
  const loadVideoFile = body.workflow['40'].inputs.file ?? body.workflow['40'].inputs.video;
  assert.equal(loadVideoFile, `qwendirector/storyboard-continuation/${boardId.slice(0, 8)}/run-1.mp4`, 'имя файла тейка стабильно, путь не раскрывается');
  const links = readIndexFile().boards[boardId].directorLinks;
  assert.equal(links.SH002.jobId, job.job.jobId);
  console.log('  ok: prepare: previous_shot проведён (видео-ссылка + MotionContext/Trim, хвост 22 кадра)');
  checks += 1;

  // Тейк короче хвоста — серия честно ждёт, а не подменяет референсом.
  // runId меняется: новый digest предыдущего тейка → план снова create-job,
  // и уже исполнительная проверка длины отклоняет короткий тейк.
  boardProject.shots[0].currentTake = { current: true, assetVersionId: takeAvId, durationS: 0.1 };
  boardProject.shots[0].runs = [{ runId: 'run-2', selected: true, completed: true, hasOutput: true, width: 960, height: 544 }];
  const waiting = await prepare({});
  assert.equal(waiting.statusCode, 200, waiting.body);
  const waitingItems = waiting.json().items;
  assert.equal(waitingItems[1].state, 'waiting-previous');
  assert.match(String(waitingItems[1].reason), /короче хвоста/, 'причина — короткий тейк');
  boardProject.shots[0].currentTake = { current: true, assetVersionId: takeAvId, durationS: 4.5 };
  boardProject.shots[0].runs = [{ runId: 'run-1', selected: true, completed: true, hasOutput: true, width: 960, height: 544 }];
  console.log('  ok: prepare: тейк короче хвоста → waiting-previous с ясной причиной');
  checks += 1;
  delete process.env.QWEN_STORYBOARD_MOTION;
}

// ——— prepare: два одновременных prepare одной доски (async fake-адаптер) ———

{
  // Гонка «оба запроса зашли до первой мутации»: fake-адаптер с задержками
  // делает окно гонки реальным (без сериализации оба запроса увидели бы
  // «сцены нет» и создали дубли). Сериализация в пределах одного процесса
  // API обязана дать: не больше одной новой сцены и одной задачи на
  // готовый план; индекс — одна верная ссылка.
  const boardId2 = 'b2'.repeat(16);
  const concurrencyDir = mkdtempSync(join(tmpdir(), 'storyboard-prep-concurrent-'));
  writeFileSync(join(concurrencyDir, 'index.json'), JSON.stringify({
    version: 1,
    boards: {
      [boardId2]: {
        projectId, title: 'Concurrent-доска', approved: false,
        directorLinks: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      },
    },
  }, null, 2));
  const scenesBefore = directorState.scenes.length;
  const jobsBefore = directorState.jobs.length;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const asyncDirector = {
    ...director,
    getProject: async (id) => { await delay(25); return director.getProject(id); },
    createScene: async (pid, title) => { await delay(25); return director.createScene(pid, title); },
    createShot: async (...args) => { await delay(5); return director.createShot(...args); },
    importAsset: async (...args) => { await delay(5); return director.importAsset(...args); },
    createDirectorJob: async (body) => { await delay(10); return director.createDirectorJob(body); },
  };
  const concApp = buildApp({ director: asyncDirector }, { dataDir: concurrencyDir });
  await concApp.ready();
  const url = `/v1/storyboard/boards/${boardId2}/prepare`;
  const [firstRes, secondRes] = await Promise.all([
    concApp.inject({ method: 'post', url, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } }),
    concApp.inject({ method: 'post', url, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } }),
  ]);
  assert.equal(firstRes.statusCode, 200, firstRes.body);
  assert.equal(secondRes.statusCode, 200, secondRes.body);
  // Какой запрос первым — не важно: важны итоги обеих подготовок.
  const allItems = [...firstRes.json().items, ...secondRes.json().items];
  const createdItems = allItems.filter((item) => item.shotKey === 'SH001' && item.state === 'awaiting_approval');
  const skippedItems = allItems.filter((item) => item.shotKey === 'SH001' && item.state === 'skip-existing');
  assert.equal(createdItems.length, 1, 'SH001 создана ровно одной из двух параллельных подготовок');
  assert.equal(skippedItems.length, 1, 'второй prepare увидел готовую ссылку → skip-existing');
  assert.equal(directorState.scenes.filter((scene) => scene.title === `Раскадровка ${boardId2.slice(0, 8)}`).length, 1, 'сцена одна: дубли не созданы');
  assert.equal(directorState.scenes.length, scenesBefore + 1, 'ровно одна новая сцена');
  assert.equal(directorState.jobs.length, jobsBefore + 1, 'задача одна: не больше одной на параллельных prepare');
  // Индекс конкурентного каталога: ссылка ровно одна, jobId — созданный.
  const concIndex = JSON.parse(readFileSync(join(concurrencyDir, 'index.json'), 'utf8'));
  const concLinks = concIndex.boards[boardId2].directorLinks;
  assert.deepEqual(Object.keys(concLinks), ['SH001'], 'ожидающий шот ссылок не плодит');
  assert.equal(concLinks.SH001.jobId, createdItems[0].jobId);
  assert.ok(concLinks.SH001.shotId && concLinks.SH001.digest);
  await concApp.close();
  rmSync(concurrencyDir, { recursive: true, force: true });
  console.log('  ok: prepare: два одновременных prepare — не больше одной сцены/задачи, индекс цел');
  checks += 1;
}

// ——— гонка prepare × POST director-link: детерминированный барьер ———

{
  // Гонка из финального ревью: prepare держит блокировку доски, берёт
  // снимок directorLinks и ПОСЛЕ await заменяет весь объект; параллельный
  // POST director-link мог получить 200, но его запись пропадала. Фикс:
  // director-link сериализован той же блокировкой доски (withBoardLock) и
  // перечитывает индекс внутри неё. Барьер детерминированный: prepare
  // «висит» на createDirectorJob, пока тест отправит director-link в окно
  // гонки; без реального времени и сна — только события заглушки.
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const newBarrier = () => {
    let signalEntered = () => {};
    let openRelease = () => {};
    const entered = new Promise((resolve) => { signalEntered = resolve; });
    const release = new Promise((resolve) => { openRelease = resolve; });
    return { entered, release, signalEntered, openRelease };
  };
  let barrier = newBarrier();
  const raceDirector = {
    ...director,
    createDirectorJob: async (body) => {
      const job = await director.createDirectorJob(body);
      const current = barrier;   // барьер меняется между раундами
      current.signalEntered();   // prepare дошёл до окна гонки
      await current.release;     // держим окно, пока тест его не откроет
      return job;
    },
  };
  const writeBoardIndex = (dir, boards) => writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, boards }, null, 2));
  const boardEntry = (title) => ({ projectId, title, approved: false, directorLinks: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const withTimeout = async (promise, label) => {
    const guard = setTimeout(() => { throw new Error(`TIMEOUT: ${label}`); }, 10_000);
    try { return await promise; } finally { clearTimeout(guard); }
  };

  // Раунд 1 — РАЗНЫЕ shotKey и вторая доска в том же индексе:
  // director-link (SH002) приходит в окно prepare (SH001) той же доски,
  // director-link (SH001) — на вторую доску (своя цепочка блокировки).
  {
    const raceDir = mkdtempSync(join(tmpdir(), 'storyboard-link-race-'));
    const raceBoardId = 'c3'.repeat(16);
    const secondBoardId = 'd4'.repeat(16);
    writeBoardIndex(raceDir, { [raceBoardId]: boardEntry('Race-доска'), [secondBoardId]: boardEntry('Вторая доска') });
    const readRaceIndex = () => JSON.parse(readFileSync(join(raceDir, 'index.json'), 'utf8'));
    barrier = newBarrier();
    const raceApp = buildApp({ director: raceDirector }, { dataDir: raceDir });
    await raceApp.ready();
    const manualJobId = randomUUID();
    const manualShotId = randomUUID();
    const preparePromise = raceApp.inject({ method: 'post', url: `/v1/storyboard/boards/${raceBoardId}/prepare`, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } });
    await withTimeout(barrier.entered, 'prepare не дошёл до окна гонки');
    const linkSameBoard = raceApp.inject({ method: 'post', url: `/v1/storyboard/boards/${raceBoardId}/director-link`, payload: { shotKey: 'SH002', directorJobId: manualJobId }, headers: { 'content-type': 'application/json' } });
    const linkSecondBoard = raceApp.inject({ method: 'post', url: `/v1/storyboard/boards/${secondBoardId}/director-link`, payload: { shotKey: 'SH001', directorShotId: manualShotId }, headers: { 'content-type': 'application/json' } });
    // Детерминированная проверка сериализации: исправленный director-link
    // стоит в очереди той же блокировки доски и НЕ может завершиться, пока
    // prepare держит окно; без исправления он выполняется сразу в окне —
    // и тогда его запись пропадёт под финальной записью prepare (улавливается
    // ниже). Ждём либо завершение в окне (гонка), либо истечение срока
    // (сериализация) — без предположений о скорости диспетча inject.
    const sameBoardLandedInWindow = await Promise.race([
      linkSameBoard.then(() => true, () => true),
      delay(500).then(() => false),
    ]);
    barrier.openRelease();
    const [prepRes, linkRes, secondRes] = await withTimeout(Promise.all([preparePromise, linkSameBoard, linkSecondBoard]), 'гонка director-link/prepare не завершилась');
    assert.equal(prepRes.statusCode, 200, prepRes.body);
    assert.equal(linkRes.statusCode, 200, linkRes.body);
    assert.equal(secondRes.statusCode, 200, secondRes.body);
    const prepItem = prepRes.json().items.find((item) => item.shotKey === 'SH001');
    assert.equal(prepItem.state, 'awaiting_approval');
    assert.ok(prepItem.jobId, 'prepare создал задачу');
    // Оба подтверждённых результата учтены: ссылка prepare (SH001) и
    // подтверждённый director-link (SH002) на ту же доску — до фикса
    // ссылка SH002 пропадала под финальной записью prepare, несмотря на 200.
    const raceLinks = readRaceIndex().boards[raceBoardId].directorLinks;
    assert.equal(raceLinks.SH001.jobId, prepItem.jobId);
    assert.ok(raceLinks.SH001.shotId && raceLinks.SH001.digest);
    assert.equal(raceLinks.SH002?.jobId, manualJobId, 'подтверждённый director-link не потерян финальной записью prepare');
    assert.deepEqual(raceLinks.SH002, { jobId: manualJobId });
    // Ответ 200 director-link совпадает с итогом: он видит ссылку prepare
    // (индекс перечитан внутри блокировки).
    assert.equal(linkRes.json().directorLinks.SH001.jobId, prepItem.jobId);
    assert.equal(linkRes.json().directorLinks.SH002.jobId, manualJobId);
    // Механизм: сериализация — исправленный director-link не может
    // завершиться в окне выполняющегося prepare (без фикса здесь
    // же выше потерялась бы именно подтверждённая запись SH002).
    assert.equal(sameBoardLandedInWindow, false, 'director-link сериализован блокировкой доски: не может завершиться в окне выполняющегося prepare');
    // Вторая доска гонки не задела: её подтверждённая запись учтена,
    // чужих ссылок у неё не появилось.
    const secondLinks = readRaceIndex().boards[secondBoardId].directorLinks;
    assert.deepEqual(Object.keys(secondLinks), ['SH001']);
    assert.equal(secondLinks.SH001.shotId, manualShotId);
    assert.equal(secondRes.json().directorLinks.SH001.shotId, manualShotId);
    await raceApp.close();
    rmSync(raceDir, { recursive: true, force: true });
    console.log('  ok: гонка под барьером: разные shotKey — обе ссылки учтены, вторая доска цела');
    checks += 1;
  }

  // Раунд 2 — ОДИНАКОВЫЙ shotKey: prepare создаёт задачу для SH001, а в
  // окно гонки приходит director-link на тот же SH001. Оба подтверждения
  // остаются: структурная привязка prepare (shotId) и явный jobId из
  // director-link — он выполнен после завершения prepare, последняя явная
  // мутация выигрывает поле; ответ 200 совпадает с итоговой записью.
  // digest авто-созданной задачи при этом ИНВАЛИДИРОВАН: явная смена jobId
  // привязала бы старый digest (он описывал задачу prepare) к чужой
  // задаче — ошибка согласованности, исправленная в director-link.
  {
    const raceDir = mkdtempSync(join(tmpdir(), 'storyboard-link-same-'));
    const raceBoardId = 'e5'.repeat(16);
    writeBoardIndex(raceDir, { [raceBoardId]: boardEntry('Same-shotKey-доска') });
    barrier = newBarrier();
    const raceApp = buildApp({ director: raceDirector }, { dataDir: raceDir });
    await raceApp.ready();
    const manualJobId = randomUUID();
    const preparePromise = raceApp.inject({ method: 'post', url: `/v1/storyboard/boards/${raceBoardId}/prepare`, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } });
    await withTimeout(barrier.entered, 'prepare не дошёл до окна гонки (тот же shotKey)');
    const linkRes = raceApp.inject({ method: 'post', url: `/v1/storyboard/boards/${raceBoardId}/director-link`, payload: { shotKey: 'SH001', directorJobId: manualJobId }, headers: { 'content-type': 'application/json' } });
    // Та же проверка сериализации: в окне выполняющегося prepare director-link
    // завершиться не может (очередь той же блокировки доски).
    const sameShotLandedInWindow = await Promise.race([
      linkRes.then(() => true, () => true),
      delay(500).then(() => false),
    ]);
    barrier.openRelease();
    const [prepRes, linkResult] = await withTimeout(Promise.all([preparePromise, linkRes]), 'гонка на одном shotKey не завершилась');
    assert.equal(prepRes.statusCode, 200, prepRes.body);
    assert.equal(linkResult.statusCode, 200, linkResult.body);
    const prepItem = prepRes.json().items.find((item) => item.shotKey === 'SH001');
    assert.equal(prepItem.state, 'awaiting_approval');
    assert.ok(prepItem.jobId);
    assert.notEqual(prepItem.jobId, manualJobId, 'prepare создал свою задачу, ручную ссылку не переиспользовал');
    const scene = directorState.scenes.find((item) => item.title === `Раскадровка ${raceBoardId.slice(0, 8)}`);
    const catalogShot = scene?.shots.find((item) => item.title === 'SH001');
    assert.ok(catalogShot, 'шот каталога создан');
    const finalLinks = JSON.parse(readFileSync(join(raceDir, 'index.json'), 'utf8')).boards[raceBoardId].directorLinks;
    // Оба результата учтены для одного shotKey:
    assert.equal(finalLinks.SH001.shotId, String(catalogShot.shotId), 'привязка к шоту каталога от prepare сохранена');
    // digest НЕ сохраняется: jobId явно сменён на ручную задачу; старый
    // digest описывал задачу prepare, и его привязка к чужому jobId
    // заставила бы следующий prepare вернуть skip-existing (см. регрессию
    // «ручной director-link» ниже).
    assert.equal(finalLinks.SH001.digest, undefined, 'digest инвалидирован явной сменой jobId — привязка к чужой задаче недопустима');
    assert.equal(finalLinks.SH001.jobId, manualJobId, 'явный jobId из director-link применён');
    assert.deepEqual(linkResult.json().directorLinks.SH001, finalLinks.SH001, 'ответ 200 совпадает с итоговой записью');
    // Механизм: сериализация — в окне выполняющегося prepare director-link
    // завершиться не может (без фикса jobId от prepare затирал бы ручную
    // ссылку, подтверждённую 200).
    assert.equal(sameShotLandedInWindow, false, 'director-link сериализован блокировкой доски: не может завершиться в окне выполняющегося prepare');
    await raceApp.close();
    rmSync(raceDir, { recursive: true, force: true });
    console.log('  ok: гонка под барьером: одинаковый shotKey — оба результата учтены, ответ равен записи');
    checks += 1;
  }

  // Раунд 3а — освобождение блокировки после исключения внутри блокировки
  // prepare (сбой каталога Director): честный 500 SB_INTERNAL, индекс не
  // испорчен; цепочка доски не зависла — director-link и новый prepare
  // той же доски выполняются.
  {
    const failDir = mkdtempSync(join(tmpdir(), 'storyboard-link-lockfail-'));
    const failBoardId = 'f6'.repeat(16);
    writeBoardIndex(failDir, { [failBoardId]: boardEntry('Lock-fail-доска') });
    const failingDirector = { ...director, getProject: async () => { throw new Error('STUB_CATALOG_DOWN'); } };
    const failApp = buildApp({ director: failingDirector }, { dataDir: failDir });
    await failApp.ready();
    const failed = await failApp.inject({ method: 'post', url: `/v1/storyboard/boards/${failBoardId}/prepare`, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } });
    assert.equal(failed.statusCode, 500, failed.body);
    assert.equal(failed.json().code, 'SB_INTERNAL');
    assert.deepEqual(JSON.parse(readFileSync(join(failDir, 'index.json'), 'utf8')).boards[failBoardId].directorLinks, {}, 'упавший prepare не записал ссылки');
    const workingApp = buildApp({}, { dataDir: failDir });
    await workingApp.ready();
    const manualJobId = randomUUID();
    const afterLink = await workingApp.inject({ method: 'post', url: `/v1/storyboard/boards/${failBoardId}/director-link`, payload: { shotKey: 'SH001', directorJobId: manualJobId }, headers: { 'content-type': 'application/json' } });
    assert.equal(afterLink.statusCode, 200, afterLink.body);
    const afterPrepare = await workingApp.inject({ method: 'post', url: `/v1/storyboard/boards/${failBoardId}/prepare`, payload: { expectedInputHash: currentHash }, headers: { 'content-type': 'application/json' } });
    assert.equal(afterPrepare.statusCode, 200, afterPrepare.body);
    // Ручная ссылка без digest не переиспользуется — planning создаёт новую
    // задачу; сам факт выполнения запроса доказывает, что цепочка не зависла.
    assert.equal(afterPrepare.json().items[0].state, 'awaiting_approval', 'новый prepare той же доски выполнен — блокировка не зависла');
    await failApp.close();
    await workingApp.close();
    rmSync(failDir, { recursive: true, force: true });
    console.log('  ok: блокировка освобождена после исключения в prepare: 500 честный, следующий запрос выполнен');
    checks += 1;
  }

  // Раунд 3б — исключение, ПАРЯЩЕЕ из-под блокировки director-link
  // (сбой записи индекса — каталог только для чтения): запрос получает
  // 500, но цепочка доски не зависла: после восстановления прав записи
  // следующий director-link возвращает 200 и записывает ссылку.
  {
    const roDir = mkdtempSync(join(tmpdir(), 'storyboard-link-ro-'));
    const roBoardId = 'a7'.repeat(16);
    writeBoardIndex(roDir, { [roBoardId]: boardEntry('Read-only-доска') });
    const roApp = buildApp({}, { dataDir: roDir });
    await roApp.ready();
    const manualJobId = randomUUID();
    const linkUrl = `/v1/storyboard/boards/${roBoardId}/director-link`;
    const linkPayload = { shotKey: 'SH001', directorJobId: manualJobId };
    let failed;
    chmodSync(roDir, 0o555);
    try {
      failed = await roApp.inject({ method: 'post', url: linkUrl, payload: linkPayload, headers: { 'content-type': 'application/json' } });
    } finally {
      chmodSync(roDir, 0o755);
    }
    assert.equal(failed.statusCode, 500, failed.body);
    const recovered = await roApp.inject({ method: 'post', url: linkUrl, payload: linkPayload, headers: { 'content-type': 'application/json' } });
    assert.equal(recovered.statusCode, 200, recovered.body);
    const roLinks = JSON.parse(readFileSync(join(roDir, 'index.json'), 'utf8')).boards[roBoardId].directorLinks;
    assert.equal(roLinks.SH001.jobId, manualJobId, 'после исключения блокировка освобождена: ссылка записана');
    await roApp.close();
    rmSync(roDir, { recursive: true, force: true });
    console.log('  ok: блокировка освобождена после исключения из-под блокировки director-link: 500, затем 200');
    checks += 1;
  }
}

// ——— Ручной director-link: согласованность digest (регрессия ошибки,
// найденной после фикса гонки) ———
//
// Ошибка согласованности: spread слияния в POST director-link сохранял
// digest авто-созданной задачи prepare. Явная смена directorJobId (или
// directorShotId) привязывала этот digest к ДРУГОЙ задаче/шоту — и
// следующий prepare (planStoryboardSeries) считал новую произвольную
// задачу прежней и ошибочно возвращал skip-existing. Исправление: явная
// смена jobId/shotId на другое значение инвалидирует digest; повтор без
// фактической смены ссылки его сохраняет (идемпотентность). null/
// отсутствие поля — «не менять» (действующий контракт API).

{
  const dir = mkdtempSync(join(tmpdir(), 'storyboard-link-rebind-'));
  const rebindBoardId = '98'.repeat(16);
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    version: 1,
    boards: {
      [rebindBoardId]: { projectId, title: 'Rebind-доска', approved: false, directorLinks: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    },
  }, null, 2));
  const readRebindIndex = () => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const rebindApp = buildApp({}, { dataDir: dir });
  await rebindApp.ready();
  const rebindInject = (method, url, payload) => rebindApp.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });
  const rebindPrepareUrl = `/v1/storyboard/boards/${rebindBoardId}/prepare`;
  const rebindLinkUrl = `/v1/storyboard/boards/${rebindBoardId}/director-link`;

  // 1. Подготовка: SH001 → авто-созданная задача, полная ссылка индекса.
  const prep1 = await rebindInject('post', rebindPrepareUrl, { expectedInputHash: currentHash });
  assert.equal(prep1.statusCode, 200, prep1.body);
  const item1 = prep1.json().items.find((item) => item.shotKey === 'SH001');
  assert.equal(item1.state, 'awaiting_approval');
  const autoJobId = item1.jobId;
  assert.ok(autoJobId);
  const link1 = readRebindIndex().boards[rebindBoardId].directorLinks.SH001;
  assert.equal(link1.jobId, autoJobId);
  assert.ok(link1.shotId && link1.digest, 'prepare записал полную ссылку (shotId + digest)');

  // 2. Ручной director-link на ДРУГОЙ jobId того же shotKey.
  const otherJobId = randomUUID();
  const linkRes = await rebindInject('post', rebindLinkUrl, { shotKey: 'SH001', directorJobId: otherJobId });
  assert.equal(linkRes.statusCode, 200, linkRes.body);
  const link2 = readRebindIndex().boards[rebindBoardId].directorLinks.SH001;
  assert.equal(link2.jobId, otherJobId, 'явная смена jobId применена');
  assert.equal(link2.digest, undefined, 'digest инвалидирован: он описывал авто-задачу prepare, привязка к чужому jobId недопустима');
  assert.equal(link2.shotId, link1.shotId, 'shotId не менялся — сохранён');

  // 3. Следующий prepare НЕ skip-existing: создаёт корректную новую задачу.
  const jobsBefore = directorState.jobs.length;
  const prep2 = await rebindInject('post', rebindPrepareUrl, { expectedInputHash: currentHash });
  assert.equal(prep2.statusCode, 200, prep2.body);
  const item2 = prep2.json().items.find((item) => item.shotKey === 'SH001');
  assert.equal(item2.state, 'awaiting_approval', 'после явной смены jobId — новая задача, не skip-existing');
  assert.notEqual(item2.jobId, otherJobId, 'ручную привязанную задачу не переиспользовал');
  assert.notEqual(item2.jobId, autoJobId, 'создана действительно новая задача');
  assert.equal(directorState.jobs.length, jobsBefore + 1, 'ровно одна новая задача');
  const link3 = readRebindIndex().boards[rebindBoardId].directorLinks.SH001;
  assert.equal(link3.jobId, item2.jobId);
  assert.ok(link3.shotId && link3.digest, 'новая ссылка снова полная и согласованная');

  // 4. Корректный повтор БЕЗ смены ссылки сохраняет идемпотентность:
  // те же значения directorShotId/directorJobId — ссылка не меняется,
  // digest сохранён, следующий prepare — skip-existing без дублей.
  const repeatLink = await rebindInject('post', rebindLinkUrl, { shotKey: 'SH001', directorShotId: link3.shotId, directorJobId: item2.jobId });
  assert.equal(repeatLink.statusCode, 200, repeatLink.body);
  const link4 = readRebindIndex().boards[rebindBoardId].directorLinks.SH001;
  assert.deepEqual(link4, { shotId: link3.shotId, jobId: item2.jobId, digest: link3.digest }, 'повтор без смены ссылки не тронул ссылку (digest сохранён)');
  const prep3 = await rebindInject('post', rebindPrepareUrl, { expectedInputHash: currentHash });
  assert.equal(prep3.statusCode, 200, prep3.body);
  const item3 = prep3.json().items.find((item) => item.shotKey === 'SH001');
  assert.equal(item3.state, 'skip-existing', 'идемпотентность повторной подготовки сохранена');
  assert.equal(item3.jobId, item2.jobId);
  assert.equal(directorState.jobs.length, jobsBefore + 1, 'идемпотентный повтор не создал дублей');

  // 5. null/отсутствие поля — «не менять» (контракт): повторный вызов без
  // полей вообще не трогает ссылку; jobId, совпадающий с сохранённым,
  // тоже не смена и digest не инвалидирует.
  const noFields = await rebindInject('post', rebindLinkUrl, { shotKey: 'SH001' });
  assert.equal(noFields.statusCode, 200, noFields.body);
  assert.deepEqual(readRebindIndex().boards[rebindBoardId].directorLinks.SH001, link4, 'вызов без полей не изменил ссылку');
  await rebindApp.close();
  rmSync(dir, { recursive: true, force: true });
  console.log('  ok: ручной director-link: смена jobId — новая задача (не skip-existing); повтор без смены ссылки — идемпотентность');
  checks += 1;
}

{
  // Случай замены shotId: явная смена привязки к шоту каталога при том же
  // jobId нарушает связь job/shot — digest, записанный для прежней пары
  // (шот, задача), нельзя привязывать к новой. Следующий prepare обязан
  // создать новую задачу (не skip-existing) и записать согласованную ссылку.
  const dir = mkdtempSync(join(tmpdir(), 'storyboard-link-shotid-'));
  const shotBoardId = '76'.repeat(16);
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    version: 1,
    boards: {
      [shotBoardId]: { projectId, title: 'ShotId-доска', approved: false, directorLinks: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    },
  }, null, 2));
  const readShotIndex = () => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
  const shotApp = buildApp({}, { dataDir: dir });
  await shotApp.ready();
  const shotInject = (method, url, payload) => shotApp.inject({ method, url, payload, headers: { 'content-type': 'application/json' } });

  const prep1 = await shotInject('post', `/v1/storyboard/boards/${shotBoardId}/prepare`, { expectedInputHash: currentHash });
  assert.equal(prep1.statusCode, 200, prep1.body);
  const item1 = prep1.json().items.find((item) => item.shotKey === 'SH001');
  assert.equal(item1.state, 'awaiting_approval');
  const link1 = readShotIndex().boards[shotBoardId].directorLinks.SH001;
  assert.ok(link1.shotId && link1.jobId && link1.digest);

  // Явная замена directorShotId (jobId не меняется).
  const otherShotId = randomUUID();
  const linkRes = await shotInject('post', `/v1/storyboard/boards/${shotBoardId}/director-link`, { shotKey: 'SH001', directorShotId: otherShotId });
  assert.equal(linkRes.statusCode, 200, linkRes.body);
  const link2 = readShotIndex().boards[shotBoardId].directorLinks.SH001;
  assert.equal(link2.shotId, otherShotId, 'явная замена shotId применена');
  assert.equal(link2.jobId, link1.jobId, 'jobId не менялся');
  assert.equal(link2.digest, undefined, 'digest инвалидирован: связь job/shot нарушена явной заменой shotId');

  // Следующий prepare — новая задача, не skip-existing; ссылка согласована.
  const jobsBefore = directorState.jobs.length;
  const prep2 = await shotInject('post', `/v1/storyboard/boards/${shotBoardId}/prepare`, { expectedInputHash: currentHash });
  assert.equal(prep2.statusCode, 200, prep2.body);
  const item2 = prep2.json().items.find((item) => item.shotKey === 'SH001');
  assert.equal(item2.state, 'awaiting_approval', 'после явной замены shotId — новая задача, не skip-existing');
  assert.notEqual(item2.jobId, link1.jobId, 'задачу старой привязки не переиспользовал');
  assert.equal(directorState.jobs.length, jobsBefore + 1, 'ровно одна новая задача');
  const link3 = readShotIndex().boards[shotBoardId].directorLinks.SH001;
  assert.equal(link3.jobId, item2.jobId);
  assert.ok(link3.shotId && link3.digest, 'новая ссылка снова полная и согласованная');
  await shotApp.close();
  rmSync(dir, { recursive: true, force: true });
  console.log('  ok: ручной director-link: замена shotId — digest не привязан к новой паре, prepare создаёт новую задачу');
  checks += 1;
}

// ——— import-take: готовый ролик проекта → тейк доски ———

const haveFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const haveFfprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
if (!haveFfmpeg || !haveFfprobe) {
  console.log('  skip: import-take (нет локального ffmpeg/ffprobe)');
} else {
  const testVideo = join(dataDir, 'test-take.mp4');
  const gen = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=96x64:rate=24', '-t', '1', '-pix_fmt', 'yuv420p', testVideo], { timeout: 60_000 });
  assert.equal(gen.status, 0, 'тестовое видео сгенерировано локально');
  const takeBytes = readFileSync(testVideo);
  rmSync(testVideo);
  const takeAvId = randomUUID();
  const takeStorageKey = `stub/take-${takeAvId.slice(0, 8)}`;
  projectVideoAssets.push({
    id: takeAvId, mime_type: 'video/mp4', byte_size: takeBytes.length,
    sha256: sha256Hex(takeBytes), storage_key: takeStorageKey,
  });
  videoBytesByKey.set(takeStorageKey, takeBytes);
  const stagingDir = join(dataDir, 'input', 'staging');

  {
    const res = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: takeAvId, expectedInputHash: currentHash });
    assert.equal(res.statusCode, 201, res.body);
    const data = res.json();
    assert.equal(data.boardId, boardId);
    assert.equal(data.shotId, 'SH001');
    assert.equal(data.currentTake.current, true);
    assert.equal(typeof data.inputHash, 'string');
    assert.equal(data.revision, 3);
    assert.equal(bridgeTakeCalls.length, 1);
    const call = bridgeTakeCalls[0];
    assert.equal(call.boardId, boardId);
    assert.equal(call.shotId, 'SH001');
    assert.equal(call.assetVersionId, takeAvId);
    assert.equal(call.projectId, projectId);
    assert.equal(call.sha256, sha256Hex(takeBytes), 'мосту уходит проверенный CAS-хеш');
    assert.equal(call.width, 96); assert.equal(call.height, 64);
    assert.ok(call.durationS > 0 && call.durationS <= 2, 'локальный ffprobe измерил длительность');
    assert.equal(call.hasAudio, false);
    assert.ok(String(call.sourceFile).endsWith('.mp4') && String(call.sourceFile).startsWith(stagingDir), 'файл записан во временный каталог');
    assert.deepEqual(existsSync(stagingDir) ? readdirSync(stagingDir) : [], [], 'staging очищен после успешного импорта');
    console.log('  ok: import-take: принадлежность/CAS-хеш/ffprobe/запись мосту/staging очищен → 201');
    checks += 1;
  }

  {
    // Контрактные отказы: чужой ассет, не-видео, битый хеш, мусор, stale, формат.
    const notInProject = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: randomUUID(), expectedInputHash: currentHash });
    assert.equal(notInProject.statusCode, 404);
    assert.equal(notInProject.json().code, 'ASSET_NOT_IN_PROJECT', 'принадлежность проекту проверяет сервер');
    const imageAvId = randomUUID();
    projectVideoAssets.push({ id: imageAvId, mime_type: 'image/png', byte_size: 10, sha256: 'e'.repeat(64), storage_key: 'stub/image' });
    videoBytesByKey.set('stub/image', Buffer.alloc(10));
    const notVideo = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: imageAvId, expectedInputHash: currentHash });
    assert.equal(notVideo.statusCode, 400);
    assert.equal(notVideo.json().code, 'SB_IMPORT_NOT_VIDEO');
    const badShaAvId = randomUUID();
    projectVideoAssets.push({ id: badShaAvId, mime_type: 'video/mp4', byte_size: takeBytes.length, sha256: 'f'.repeat(64), storage_key: takeStorageKey });
    const hashMismatch = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: badShaAvId, expectedInputHash: currentHash });
    assert.equal(hashMismatch.statusCode, 409);
    assert.equal(hashMismatch.json().code, 'SB_IMPORT_HASH_MISMATCH', 'байты не сходятся с CAS-записью');
    const junkAvId = randomUUID();
    const junkBytes = Buffer.from('это не видео, но хеш честный');
    projectVideoAssets.push({ id: junkAvId, mime_type: 'video/mp4', byte_size: junkBytes.length, sha256: sha256Hex(junkBytes), storage_key: `stub/junk-${junkAvId.slice(0, 8)}` });
    videoBytesByKey.set(`stub/junk-${junkAvId.slice(0, 8)}`, junkBytes);
    const junk = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: junkAvId, expectedInputHash: currentHash });
    assert.equal(junk.statusCode, 400);
    assert.match(String(junk.json().code), /^SB_IMPORT_PROBE_FAILED$|^SB_FFMPEG_MISSING$/, 'локальный ffprobe отклонил мусор');
    const stale = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: takeAvId, expectedInputHash: 'a'.repeat(64) });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, 'STALE_INPUT');
    const badFormat = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH001/import-take`, { assetVersionId: 'not-a-uuid', expectedInputHash: currentHash });
    assert.equal(badFormat.statusCode, 400);
    assert.equal(badFormat.json().code, 'INVALID_ASSET_VERSION_ID');
    const notOnBoard = await inject('post', `/v1/storyboard/boards/${boardId}/shots/SH999/import-take`, { assetVersionId: takeAvId, expectedInputHash: currentHash });
    assert.equal(notOnBoard.statusCode, 404);
    assert.equal(notOnBoard.json().code, 'SB_NOT_FOUND');
    assert.deepEqual(existsSync(stagingDir) ? readdirSync(stagingDir) : [], [], 'staging не засоряется при отказах');
    console.log('  ok: import-take: чужой ассет/не-видео/битый хеш/мусор/stale/формат/шот — честные коды');
    checks += 1;
  }
}

await app.close();
rmSync(dataDir, { recursive: true, force: true });
console.log(`storyboard prep routes smoke: ${checks} проверок пройдено`);
