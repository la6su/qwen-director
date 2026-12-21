/**
 * серверный API /v1/storyboard/* (Fastify), этап интеграции
 * реального ComfyUI Storyboard Agent в Director без передачи приватных данных
 * наружу. Авторизация — штатный глобальный Bearer-препроцессор приложения
 * (QWEN_API_TOKEN); дополнительных механизмов нет. БД не используется;
 * состояние досок — в каталоге QWEN_STORYBOARD_DATA (вне Git) через upstream
 * StoryboardStore (мост scripts/storyboard_bridge.py) + локальный индекс
 * <dataDir>/index.json (связь board ↔ Director projectId, утверждение, ссылки
 * на шоты/задачи Director).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ФИКСИРОВАННЫЙ КОНТРАКТ МАРШРУТОВ И PAYLOAD/RESPONSE (этап 1)
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Общие правила:
 * - boardId — 32-символьный hex UUID upstream-проекта; shotKey — «SHnnn»;
 *   projectId/shotId/jobId/assetId — UUID (или 32-hex для assetId).
 * - Мутации принимают expectedRevision (целая ревизия upstream-проекта);
 *   при расхождении — 409 {code:'SB_REVISION_CONFLICT'}. Prompt-записи
 *   дополнительно требуют expectedBasis (64-hex basis шота из GET доски);
 *   расхождение — 409 {code:'SB_BASIS_CONFLICT'}. Поля settings/абсолютные
 *   пути/секреты наружу не передаются; ошибки моста маппятся в коды SB_*.
 * -GET /v1/storyboard/boards/:boardId возвращает {inputHash, revision}.
 *   expectedInputHash в prepare/import-take НЕОБЯЗАТЕЛЕН; если передан и не
 *   совпадает с текущим — 409 STALE_INPUT. Хеш охватывает ревизию, шоты,
 *   референсы, секции промптов и basis. Чего хеш НЕ покрывает: изменения
 *   runs/current_take — импорт тейка пишет через мост без смены ревизии,
 *   поэтому «хеш совпал» НЕ означает «тейк не импортирован». Подготовка
 *   читает доску заново внутри запроса, а предыдущий текущий тейк входит в
 *   digest задачи, что ограничивает влияние этого окна.
 *
 * GET /v1/storyboard/status
 *   200 {enabled:boolean, reason?:'STORYBOARD_DISABLED', configured:{root,python,data,baseUrl,model}:boolean,
 *        queue:{depth:number,running:boolean}, issues:string[] (только коды),
 *        maxImageBytes:number|null (лимит загружаемого PNG/JPEG на сервере)}
 *
 * GET /v1/storyboard/boards?projectId=<uuid>
 *   200 {boards:[{boardId,projectId,title,revision,updatedAt,approved,shotCount,source:{width,height}}]}
 *   404 при неизвестном projectId (если хранилище проектов доступно).
 *
 * POST /v1/storyboard/boards
 *   Вход: {projectId:uuid, source:'blank'|'example'|'image', title?:string(≤200),
 *          width?:int(32..4096, кратно 32), height?:int, seed?:int(≥-1),
 *          image?:{contentBase64:string(строгий base64), name?:string}}
 *   'example' — пример «The Next Stop» из upstream (холст по умолчанию 960×544);
 *   'image' — свой PNG/JPEG: лимит QWEN_STORYBOARD_MAX_IMAGE_BYTES (по умолч.
 *   12 MiB) и защита от decompression bomb (≤40 MP, как upstream);
 *   'blank' — чистый доска без исходника для ручного плана.
 *   201 {boardId,projectId,title,revision,source:{width,height,sha256}};
 *   400 INVALID_* / SB_IMAGE_*; 404 PROJECT_NOT_FOUND; 409 при конфликте ревизии.
 *   Досок на проект может быть несколько (версии/альтернативы).
 *
 * GET /v1/storyboard/boards/:boardId
 *   200 {boardId,projectId,approved,directorLinks:{SHnnn:{shotId?,jobId?}},
 *        revision,inputHash,title,updatedAt,source:{width,height,sha256},
 *        shots:[…упрощённые шоты upstream: id,title,duration_s,width,height,
 *              framing,camera,action,dialogue,sound,start_state,end_state,
 *              reference_asset_ids,continuation,runs:[{runId,status,completed,
 *              hasOutput}],prompt:{sections?,basis}?],
 *        assets:[{id,name,role,description,parent_id?,region_id?,box?,width,
 *              height,sha256,origin?,character_name?,reference_kind?,views?,
 *              review_status?}],
 *        extraction:{…},regions:[{id,box,…}],operation?:{id,kind,status,detail},
 *        assembly?:{shotRuns,createdAt},basisByShot:{SHnnn:64-hex|null}}
 *   404 SB_NOT_FOUND.
 *
 * PATCH /v1/storyboard/boards/:boardId
 *   Вход: {changes:{title?,width?,height?,seed?}, expectedRevision?:int}
 *   200 как GET-доска (обновлённая); 409 SB_REVISION_CONFLICT.
 *
 * POST /v1/storyboard/boards/:boardId/approve
 *   Вход: {approved:boolean} — ЯВНОЕ действие: утверждённая доска не
 *   перезаписывается анализом без overwriteApproved (см. ниже).
 *   200 {boardId,approved,updatedAt}.
 *
 * POST /v1/storyboard/boards/:boardId/shots
 *   Вход: {shot:{title?,durationSeconds:number(0..120],width?,height?,framing?,
 *          camera?,action?,dialogue?,sound?,startState?,endState?,
 *          continuationMode?:'none'|'external_workflow'|'previous_shot',
 *          referenceAssetIds?:[assetId]}, expectedRevision?:int}
 *   201 {shotId:'SHnnn',shot,revision,inputHash}; 409 SB_REVISION_CONFLICT.
 *   Ручной шот допустим даже с 0 референсов («чистый план» без LLM);
 *   для генерации референсы всё равно требуются (проверка upstream).
 *
 * PATCH /v1/storyboard/boards/:boardId/shots/:shotKey
 *   Вход: {changes:{title?,durationSeconds?,width?,height?,framing?,camera?,
 *          action?,dialogue?,sound?,startState?,endState?,referenceAssetIds?,
 *          continuationMode?}, expectedRevision?:int}
 *   200 {shotId,shot,revision,inputHash}; 409 SB_REVISION_CONFLICT; 400 при
 *   нарушенных ограничениях upstream (1–9 референсов, кратность 32 и т.п.).
 *
 * POST /v1/storyboard/boards/:boardId/prompt
 *   Вход: {shotId:'SHnnn', sections:{subject_definitions,summary,
 *          retention_analysis,detailed_description,overall_soundscape,
 *          non_diegetic_music} (ровно шесть непустых строк),
 *          expectedBasis:64-hex}
 *   200 {shotId,basis,revision,promptReady,inputHash};
 *   409 SB_BASIS_CONFLICT (шот изменился с момента чтения); 400 при
 *   нарушенном контракте H3-промпта (маркеры времени, <Picture N>, диалоги).
 *
 * POST /v1/storyboard/boards/:boardId/save-plan
 *   Вход: {extraction:{project?,cast?,scene?,props?,camera_audit?,continuity?,
 *          shots:[{number,start_s,end_s,framing,camera,action,dialogue,sound,
 *          title?,start_state?,end_state?,incoming_continuation?}]},
 *          bindings:{"N":[assetId,…]}} — ручное сохранение структурированного
 *   плана (управляет store.save_plan): шоты пересоздаются, привязки референсов
 *   обязательны (1–9), промпты устаревают (basis инвалидируется).
 *   200 {revision,shotCount,inputHash}; 400 при нарушенном контракте плана.
 *
 * POST /v1/storyboard/boards/:boardId/assets
 *   Вход: {box?:[l,t,r,b] (пиксели исходника) | regionId?:string, name:string,
 *          role:'character'|'scene'|'prop'|'shot', description?:string}
 *   201 {asset,revision,inputHash}; кроп из исходника (assets/crop upstream).
 *
 * PATCH /v1/storyboard/boards/:boardId/assets/:assetId
 *   Вход: {changes:{name?,role?,description?,characterName?,referenceKind?,views?}}
 *   200 {asset,revision}.
 *
 * POST /v1/storyboard/boards/:boardId/shots/:shotKey/detail-reference
 *   Вход: {image:{contentBase64,name?}, name?, role} — import_detail_reference
 *   upstream: свой PNG/JPEG (те же лимиты и bomb-защита) становится
 *   референсом-деталью доски. 201 {asset,revision,inputHash}.
 *
 * POST /v1/storyboard/boards/:boardId/shots/:shotKey/keyframes/select
 *   Вход: {sourceAssetId,selectedAssetId,expectedRevision?:int} —
 *   select_keyframe upstream (оригинал или производный от него).
 *   200 {revision,inputHash}.
 *
 * POST /v1/storyboard/boards/:boardId/director-link
 *   Вход: {shotKey:'SHnnn', directorShotId?:uuid|null, directorJobId?:uuid|null}
 *   — связь шота доски с шотом/задачей Director (локальный индекс, вне
 *   upstream-проекта); слияние полей с существующей ссылкой. null/
 *   отсутствие поля — «не менять» (действующий контракт: явной очистки
 *   полей нет). Явная смена jobId или shotId на ДРУГОЕ значение
 *   инвалидирует сохранённый digest авто-созданной задачи prepare: он
 *   описывал прежнюю пару (шот, задача) и не может привязываться к новой —
 *   иначе следующий prepare посчитал бы чужую задачу своей и вернул бы
 *   skip-existing. Повтор без фактической смены ссылки (те же значения)
 *   digest сохраняет — идемпотентность подготовки не ломается.
 *   Запись сериализуется той же блокировкой доски, что и prepare: 200
 *   означает, что ссылка сохранена и не будет затёрта параллельной
 *   подготовкой. 200 {boardId,directorLinks}.
 *
 * GET /v1/storyboard/boards/:boardId/versions
 *   200 {revisions:int[]} — сохранённые версии плана (versions/plan-N.json).
 *
 * GET /v1/storyboard/boards/:boardId/export
 *   200 JSON-план (application/json, attachment): title,revision,extraction,
 *   regions,shots (с промптами),assets (без путей) — «открытый код»/перенос.
 *
 * POST /v1/storyboard/boards/:boardId/probe
 *   200 {model,response} — реальный StoryboardAgent.probe к loopback-серверу
 *   модели; 502 SB_LLM_UNAVAILABLE если сервер недоступен.
 *
 * POST /v1/storyboard/boards/:boardId/analyse
 *   Вход: {overwriteApproved?:boolean}.
 *   409 BOARD_APPROVED_CONFIRM_REQUIRED если доска утверждена и флаг не задан
 *   (анализ НЕ затирает утверждённую доску без явного действия).
 *   202 {operationId,boardId,kind:'analyse'}; прогресс/результат —
 *   GET /v1/storyboard/operations/:operationId.
 *
 * POST /v1/storyboard/boards/:boardId/shots/:shotKey/write
 *   202 {operationId,boardId,kind:'write',shotId} — StoryboardAgent.write
 *   (структурированный H3-промпт через LLM); результат — там же.
 *
 * GET /v1/storyboard/operations/:operationId
 *   200 {operationId,kind,boardId,state:'queued'|'running'|'succeeded'|
 *   'failed'|'cancelled'|'timed_out',progress?:string,result?:object,
 *   error?:{code,message},createdAt,startedAt?,finishedAt?}
 *
 * POST /v1/storyboard/operations/:operationId/cancel
 *   200 {operationId,state} (отмена: SIGKILL мосту); 409 если терминальна.
 *
 * POST /v1/storyboard/boards/:boardId/assemble
 *   Вход: {shotIds?:['SHnnn',…]} — сборка ВЫБРАННЫХ завершённых текущих
 *  тейков в mp4 через локальный ffmpeg (concat, -c copy) с provenance
 *   (inputs: shotId/runId/sha256/размеры; provenance.json в папке сборки).
 *   201 {assemblyId,filmSha256,sizeBytes,inputs}; 409 при отсутствии
 *   завершённых тейков (SB_REJECTED) — генерация через штатные jobs/approval
 *   подключается отдельным поручением.
 *
 * GET /v1/storyboard/boards/:boardId/assets/:assetId
 *   200 image/png (байты через безопасный путь upstream asset_path;
 *   cache-control: no-store); 404 SB_NOT_FOUND. :assetId — 32-hex идентификатор
 *   ассета либо ЕДИНСТВЕННОЕ специальное имя «source» (исходное изображение
 *   доски, внутри того же хранилища); прочие значения — 400 SB_INVALID.
 *
 * GET /v1/storyboard/boards/:boardId/assembly/film
 *   200 video/mp4 (файл из каталога данных, проверка вхождения); 404.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * Что осталось (следующие поручения): UI-экран доски; генерация тейков через
 * штатные Director jobs + approval и связь результатов с теками upstream
 * (runs); пакетная отправка нескольких панелей; перетаскивание ячеек.
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { writeFile as writeFileAsync } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import type { StoryboardConfig } from './storyboard-config.js';
import { loadStoryboardConfig } from './storyboard-config.js';
import { StoryboardBridgeClient, StoryboardBridgeError, bridgeErrorStatus } from './storyboard-bridge.js';
import { buildStoryboardH3Ref2AVGraph } from '@qwendirector/workflow-adapters/storyboard-graph-build';
import { STORYBOARD_PREP_SEED, canonicalJson, planStoryboardSeries, type PrepShotInput } from './storyboard-prep.js';

/** Лимиты обратного пути импорта готового ролика (байты/секунды). */
const MAX_IMPORT_TAKE_BYTES = 512 * 1024 * 1024;
const MAX_IMPORT_TAKE_SECONDS = 600;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOARD_ID_RE = /^[0-9a-f]{32}$/;
const SHOT_KEY_RE = /^SH\d{3}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SECTION_KEYS = ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music'] as const;

type DirectorLink = { shotId?: string; jobId?: string; digest?: string };
type BoardIndexEntry = {
  projectId: string;
  title: string;
  approved: boolean;
  directorLinks: Record<string, DirectorLink>;
  createdAt: string;
  updatedAt: string;
};
type BoardIndex = { version: 1; boards: Record<string, BoardIndexEntry> };

/**
 * Адаптер к реальной очереди/каталогу Director (PostgreSQL-хранилище).
 * Инжектируется из index.ts; без него маршруты подготовки/импорта честно
 * отвечают 503 STORYBOARD_DIRECTOR_UNAVAILABLE.
 */
export type StoryboardDirectorAdapter = {
  getProject: (projectId: string) => Promise<Record<string, any> | null>;
  createScene: (projectId: string, title: string) => Promise<Record<string, any>>;
  createShot: (sceneId: string, title: string, durationSeconds?: number) => Promise<Record<string, any>>;
  importAsset: (logicalName: string, bytes: Buffer, sha256: string, mimeType: string, actor: string) => Promise<Record<string, any>>;
  attachProjectAsset?: (projectId: string, assetVersionId: string, role: string, logicalName: string, actor: string) => Promise<unknown>;
  createDirectorJob: (body: Record<string, unknown>) => Promise<Record<string, any>>;
  getJob: (jobId: string) => Promise<Record<string, any> | null>;
  getAsset: (assetVersionId: string) => Promise<Record<string, any> | null>;
  listAssets: (projectId: string) => Promise<Array<Record<string, any>>>;
  readAssetBytes: (storageKey: string, maxBytes: number) => Promise<Buffer>;
};

type OperationState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
type Operation = {
  id: string;
  kind: 'analyse' | 'write';
  boardId: string;
  shotId?: string;
  state: OperationState;
  progress?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  controller: AbortController;
};

// ——— Утилиты ———

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Инспекция загруженного изображения: строгий base64 + магические байты.
 * PNG — сигнатура + IHDR; JPEG — обход сегментов до SOFn. Возвращает
 * размеры/расширение или код ошибки; лимиты байт/пикселей — у вызывающей
 * стороны (имеет конфиг).
 */
export function inspectImage(contentBase64: unknown, maxBytes: number, maxPixels: number): { code?: string; bytes?: Buffer; width?: number; height?: number; ext?: 'png' | 'jpg' } {
  if (typeof contentBase64 !== 'string' || contentBase64.length === 0 || contentBase64.length % 4 !== 0) return { code: 'SB_IMAGE_NOT_BASE64' };
  if (!BASE64_RE.test(contentBase64)) return { code: 'SB_IMAGE_NOT_BASE64' };
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.toString('base64') !== contentBase64) return { code: 'SB_IMAGE_NOT_BASE64' };
  if (bytes.length === 0) return { code: 'SB_IMAGE_EMPTY' };
  if (bytes.length > maxBytes) return { code: 'SB_IMAGE_TOO_LARGE' };
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width * height > maxPixels) return { code: 'SB_IMAGE_PIXEL_LIMIT' };
    return { bytes, width, height, ext: 'png' };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = bytes.readUInt16BE(offset + 5);
        const width = bytes.readUInt16BE(offset + 7);
        if (width * height > maxPixels) return { code: 'SB_IMAGE_PIXEL_LIMIT' };
        return { bytes, width, height, ext: 'jpg' };
      }
      if (marker === 0xda) break; // SOS: дальше пиксельные данные, SOF не будет.
      offset += 2 + length;
    }
    return { code: 'SB_IMAGE_INVALID' };
  }
  return { code: 'SB_IMAGE_INVALID' };
}

/**
 * Хеш входных данных доски: ревизия + шоты + референсы + содержимое секций
 * промпта (меняется без revision) + basis (защита от stale).
 */
export function computeInputHash(project: Record<string, unknown>, basisByShot: Record<string, string | null>): string {
  const shots = Array.isArray(project.shots) ? project.shots : [];
  const assets = Array.isArray(project.assets) ? project.assets : [];
  return sha256Hex(canonicalJson({
    revision: project.revision ?? null,
    shots: shots.map((shot: Record<string, unknown>) => ({
      id: shot.id ?? null,
      title: shot.title ?? null,
      duration: shot.duration_s ?? null,
      width: shot.width ?? null,
      height: shot.height ?? null,
      refs: shot.reference_asset_ids ?? [],
      basis: basisByShot[String(shot.id ?? '')] ?? null,
      promptBasis: (shot.prompt as Record<string, unknown> | null | undefined)?.basis ?? null,
      promptSections: (shot.prompt as Record<string, unknown> | null | undefined)?.sections ?? null,
    })),
    assets: assets.map((asset: Record<string, unknown>) => ({ id: asset.id ?? null, sha256: asset.sha256 ?? null })),
  }));
}

// ——— Утилиты подготовки серии и импорта тейков ———

/** Определение типа изображения по сигнатуре (PNG/JPEG). */
function detectImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Сцена Director, OWNED этой доской: отдельная, текущие сцены не трогаем. */
function storyboardSceneTitle(boardId: string): string {
  return `Раскадровка ${boardId.slice(0, 8)}`;
}

/**
 * Имя файла предыдущего тейка для LoadVideo. В графе стоит это имя-заполнитель;
 * реальный ролик воркер кладёт в каталог input ComfyUI сам: он скачивает байты
 * тейка из хранилища Director по API и загружает их в ComfyUI (upload/image)
 * под именем вида qwendirector_refs/<попытка>/…, после чего подставляет файл в
 * узел LoadVideo. Абсолютный путь наружу не раскрывается.
 */
function continuationVideoName(boardId: string, runId: string): string {
  return `qwendirector/storyboard-continuation/${boardId.slice(0, 8)}/${runId}.mp4`;
}

/**
 * Локальный ffprobe готового ролика БЕЗ сети: размеры, длительность, наличие
 * аудио. Возвращает код ошибки вместо броска — клиент получает понятный ответ.
 *
 * Асинхронный: ffprobe запускается отдельным процессом (execFile с тайм-аутом),
 * события цикла API не блокируются — даже на роликах в сотни мегабайт другие
 * запросы продолжают обслуживаться.
 */
async function probeVideoLocally(path: string): Promise<{ error?: string; width?: number; height?: number; durationS?: number; hasAudio?: boolean }> {
  const stdout = await new Promise<string | null>((resolve) => {
    execFile('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-show_entries', 'format=duration',
      '-of', 'json', path,
    ], { timeout: 30_000, encoding: 'utf8' }, (error, stdoutOut) => {
      // Ошибка процесса (нет бина, тайм-аут, ненулевой выход) — прежняя семантика.
      resolve(error ? null : String(stdoutOut ?? ''));
    });
  });
  if (stdout === null) return { error: 'SB_FFMPEG_MISSING' };
  let parsed: { streams?: Array<{ codec_type?: string; width?: number; height?: number }>; format?: { duration?: string } };
  try { parsed = JSON.parse(stdout || '{}'); } catch { return { error: 'SB_IMPORT_PROBE_FAILED' }; }
  const video = (parsed.streams ?? []).find((stream) => stream.codec_type === 'video');
  const width = Number(video?.width ?? 0); const height = Number(video?.height ?? 0);
  if (!width || !height || width < 32 || height < 32 || width > 8192 || height > 8192) return { error: 'SB_IMPORT_BAD_DIMENSIONS' };
  const durationS = Number(parsed.format?.duration ?? 0);
  if (!Number.isFinite(durationS) || durationS <= 0 || durationS > MAX_IMPORT_TAKE_SECONDS) return { error: 'SB_IMPORT_BAD_DURATION' };
  const hasAudio = (parsed.streams ?? []).some((stream) => stream.codec_type === 'audio');
  return { width, height, durationS, hasAudio };
}

// ——— Регистрация ———

type RouteOptions = {
  /** Проверка существования проекта Director (если хранилище доступно). */
  getProject?: (projectId: string) => Promise<unknown | null>;
  /** Адаптер реальной очереди Director (подготовка планов/серии, импорт тейков). */
  director?: StoryboardDirectorAdapter;
  /** Конфиг для тестов; по умолчанию — из окружения сервера. */
  config?: { config?: StoryboardConfig; issues: string[] };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerStoryboardRoutes(app: any, options: RouteOptions = {}): void {
  const loaded = options.config ?? loadStoryboardConfig();
  const config = loaded.config;
  let bridge: StoryboardBridgeClient | null = null;
  const operations = new Map<string, Operation>();

  const requireBridge = (reply: any): StoryboardBridgeClient | null => {
    if (!loaded.config) {
      reply.code(503).send({ code: loaded.issues.length ? 'STORYBOARD_UNAVAILABLE' : 'STORYBOARD_DISABLED', issues: loaded.issues });
      return null;
    }
    if (!bridge) bridge = new StoryboardBridgeClient(loaded.config);
    return bridge;
  };

  // ——— Индекс досок (локальный, вне upstream) ———

  const indexPath = (): string => resolve(config!.dataDir, 'index.json');
  const readIndex = (): BoardIndex => {
    const path = indexPath();
    if (!existsSync(path)) return { version: 1, boards: {} };
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as BoardIndex;
      if (parsed?.version === 1 && parsed.boards && typeof parsed.boards === 'object') return parsed;
    } catch { /* повреждённый индекс пересоздаётся пустым; данные проектов целы */ }
    return { version: 1, boards: {} };
  };
  const writeIndex = (index: BoardIndex): void => {
    mkdirSync(config!.dataDir, { recursive: true });
    // Уникальное имя временного файла: параллельные писатели не затирают
    // общий .tmp; rename внутри файловой системы атомарен.
    const temporary = `${indexPath()}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(index, null, 2), 'utf8');
    renameSync(temporary, indexPath());
  };
  // ——— Сериализация мутаций внутри одного процесса API ———
  //
  // index.json — файл «прочитать целиком → изменить → записать»; поиск сцены
  // по заголовку тоже не атомарен. Chain'и ниже последовательно исполняют
  // запросы одной доски и записи индекса в пределах ОДНОГО процесса API:
  // параллельные prepare одной доски не дублируют сцену, а POST director-link
  // сериализован той же блокировкой доски — подтверждённые ссылки не теряются
  // при параллельной подготовке.
  // Порядок захвата: prepare берёт блокировку доски и внутри неё — блокировку
  // индекса; director-link — только блокировку доски; import-take — только
  // блокировку индекса. Обратно (индекс → доска) никто не берёт, поэтому
  // взаимных блокировок нет. Остальные писатели индекса (создание/правика
  // доски, approve, add_shot) держат критическую секцию синхронно: между
  // readIndex и writeIndex нет await, в одном тике цикла событий запись
  // атомарна и не перепутается с другим писателем.
  // МЕЖПРОЦЕССНОЙ защиты нет: не запускайте несколько API-процессов на один
  // QWEN_STORYBOARD_DATA (ограничение зафиксировано в docs/storyboard-agent.md).
  const boardChains = new Map<string, Promise<unknown>>();
  const withBoardLock = <T>(boardId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = boardChains.get(boardId) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    boardChains.set(boardId, result.then(() => undefined, () => undefined));
    return result;
  };
  let indexChain: Promise<unknown> = Promise.resolve();
  const withIndexLock = <T>(fn: () => T): Promise<T> => {
    const result = indexChain.then(fn, fn);
    indexChain = result.then(() => undefined, () => undefined);
    return result;
  };
  const requireBoard = (reply: any, boardId: unknown): BoardIndexEntry | null => {
    if (typeof boardId !== 'string' || !BOARD_ID_RE.test(boardId)) {
      reply.code(400).send({ code: 'INVALID_BOARD_ID' });
      return null;
    }
    const entry = readIndex().boards[boardId];
    if (!entry) {
      reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'Board is not linked to any Director project.' });
      return null;
    }
    return entry;
  };

  // ——— Ошибки моста ———

  const sendBridgeError = (reply: any, error: unknown): void => {
    if (error instanceof StoryboardBridgeError) {
      reply.code(error.status).send({ code: error.code, message: error.message });
      return;
    }
    reply.code(500).send({ code: 'SB_INTERNAL', message: 'Unexpected storyboard failure.' });
  };

  // ——— Staging загруженных изображений (свои временные файлы) ———

  // Асинхронная запись: до maxImageBytes (по умолчанию 12 MiB) байты не
  // блокируют цикл событий API.
  const stageImage = async (bytes: Buffer, ext: 'png' | 'jpg'): Promise<string> => {
    const dir = resolve(config!.dataDir, 'input', 'staging');
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${randomUUID()}.${ext}`);
    await writeFileAsync(path, bytes);
    return path;
  };
  const dropStaged = (path: string | null): void => {
    if (!path) return;
    try { unlinkSync(path); } catch { /* свой staging-файл мог уже быть обработан */ }
  };

  // ——— Асинхронные операции (анализ/запись промпта) ———

  const pruneOperations = (): void => {
    const terminal = [...operations.values()].filter((operation) => operation.state !== 'queued' && operation.state !== 'running');
    if (terminal.length <= 100) return;
    terminal.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const operation of terminal.slice(0, terminal.length - 100)) operations.delete(operation.id);
  };
  const startOperation = (kind: 'analyse' | 'write', boardId: string, shotId: string | undefined, command: string, params: Record<string, unknown>): string => {
    const operation: Operation = {
      id: randomUUID(), kind, boardId, ...(shotId ? { shotId } : {}), state: 'queued',
      createdAt: new Date().toISOString(), controller: new AbortController(),
    };
    operations.set(operation.id, operation);
    pruneOperations();
    const client = bridge!;
    void (async () => {
      operation.state = 'running';
      operation.startedAt = new Date().toISOString();
      try {
        const result = await client.run(command, params, {
          timeoutMs: config!.opTimeoutMs,
          onProgress: (detail) => { operation.progress = detail; },
          signal: operation.controller.signal,
        });
        operation.state = 'succeeded';
        operation.result = {
          revision: result.revision ?? null,
          shotCount: Array.isArray(result.shots) ? result.shots.length : undefined,
          ...(result.sections ? { sections: result.sections } : {}),
          ...(result.basis ? { basis: result.basis } : {}),
        };
      } catch (error) {
        if (error instanceof StoryboardBridgeError) {
          if (error.code === 'SB_CANCELLED') operation.state = 'cancelled';
          else if (error.code === 'SB_TIMEOUT') operation.state = 'timed_out';
          else operation.state = 'failed';
          operation.error = { code: error.code, message: error.message };
        } else {
          operation.state = 'failed';
          operation.error = { code: 'SB_INTERNAL', message: 'Unexpected storyboard failure.' };
        }
      } finally {
        operation.finishedAt = new Date().toISOString();
      }
    })();
    return operation.id;
  };

  // ——— Сборка ответа доски ———

  const boardView = (boardId: string, entry: BoardIndexEntry, payload: Record<string, unknown>): Record<string, unknown> => {
    const project = (payload.project ?? {}) as Record<string, unknown>;
    const basisByShot = (payload.basisByShot ?? {}) as Record<string, string | null>;
    return {
      boardId,
      projectId: entry.projectId,
      approved: entry.approved,
      directorLinks: entry.directorLinks,
      revision: project.revision ?? null,
      inputHash: computeInputHash(project, basisByShot),
      title: project.title ?? entry.title,
      updatedAt: project.updated_at ?? entry.updatedAt,
      source: project.source ?? null,
      shots: project.shots ?? [],
      assets: project.assets ?? [],
      extraction: project.extraction ?? {},
      regions: project.regions ?? [],
      ...(project.operation ? { operation: project.operation } : {}),
      ...(project.assembly ? { assembly: project.assembly } : {}),
      basisByShot,
    };
  };

  /**
   * После мутации без полного снимка (шот/промпт/ассет) клиенту нужны свежая
   * ревизия и входной хэш: один дополнительный get_board (очередь строгая,
   * вызов быстрый). При сбое моста отдаём мутацию без хэшей — клиент
   * перечитает доску.
   */
  const refreshHashes = async (client: StoryboardBridgeClient, boardId: string): Promise<{ revision: number | null; inputHash: string | null }> => {
    try {
      const payload = await client.run('get_board', { boardId });
      const project = (payload.project ?? {}) as Record<string, unknown>;
      const basisByShot = (payload.basisByShot ?? {}) as Record<string, string | null>;
      return { revision: typeof project.revision === 'number' ? project.revision : null, inputHash: computeInputHash(project, basisByShot) };
    } catch {
      return { revision: null, inputHash: null };
    }
  };

  // ——— Маршруты ———

  app.get('/v1/storyboard/status', async (_request: any, reply: any) => {
    if (!loaded.config) {
      return reply.code(200).send({
        enabled: false,
        reason: loaded.issues.length ? 'STORYBOARD_UNAVAILABLE' : 'STORYBOARD_DISABLED',
        configured: { root: false, python: false, data: false, baseUrl: false, model: false },
        queue: { depth: 0, running: false },
        issues: loaded.issues,
        maxImageBytes: null,
      });
    }
    return reply.code(200).send({
      enabled: true,
      configured: { root: true, python: true, data: true, baseUrl: true, model: true },
      queue: bridge ? bridge.stats() : { depth: 0, running: false },
      issues: [],
      maxImageBytes: loaded.config.maxImageBytes,
    });
  });

  app.get('/v1/storyboard/boards', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const projectId = request.query?.projectId;
    if (projectId !== undefined && (typeof projectId !== 'string' || !UUID_RE.test(projectId))) return reply.code(400).send({ code: 'INVALID_PROJECT_ID' });
    try {
      const result = await client.run('list_projects', {});
      const index = readIndex();
      let projects = (result.projects ?? []) as Array<Record<string, unknown>>;
      if (projectId) projects = projects.filter((project) => index.boards[String(project.boardId)]?.projectId === projectId);
      const boards = projects
        .filter((project) => index.boards[String(project.boardId)])
        .map((project) => {
          const entry = index.boards[String(project.boardId)];
          return {
            boardId: project.boardId, projectId: entry.projectId, title: entry.title,
            revision: project.revision, updatedAt: project.updatedAt, approved: entry.approved,
            shotCount: project.shotCount, source: project.source,
          };
        });
      if (projectId && options.getProject) {
        const project = await options.getProject(projectId);
        if (!project) return reply.code(404).send({ code: 'PROJECT_NOT_FOUND' });
      }
      return reply.code(200).send({ boards });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards', { bodyLimit: Math.ceil(config ? config.maxImageBytes * 1.4 : 16 * 1024 * 1024) + 65536 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const body = request.body;
    if (!body || typeof body !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    const projectId = body.projectId;
    if (typeof projectId !== 'string' || !UUID_RE.test(projectId)) return reply.code(400).send({ code: 'INVALID_PROJECT_ID' });
    if (options.getProject) {
      try { if (!(await options.getProject(projectId))) return reply.code(404).send({ code: 'PROJECT_NOT_FOUND' }); }
      catch { return reply.code(500).send({ code: 'SB_INTERNAL', message: 'Project lookup failed.' }); }
    }
    const source = body.source;
    if (source !== 'blank' && source !== 'example' && source !== 'image') return reply.code(400).send({ code: 'INVALID_BOARD_SOURCE' });
    let staged: string | null = null;
    try {
      const params: Record<string, unknown> = { source };
      if (typeof body.title === 'string') params.title = body.title;
      if (body.width !== undefined) params.width = body.width;
      if (body.height !== undefined) params.height = body.height;
      if (body.seed !== undefined) params.seed = body.seed;
      if (source === 'image') {
        const image = body.image as Record<string, unknown> | undefined;
        const inspected = inspectImage(image?.contentBase64, config!.maxImageBytes, config!.maxImagePixels);
        if (inspected.code || !inspected.bytes || !inspected.ext) return reply.code(400).send({ code: inspected.code ?? 'SB_IMAGE_INVALID' });
        staged = await stageImage(inspected.bytes, inspected.ext);
        params.imageFile = staged;
      }
      const result = await client.run('create_board', params);
      // Критическая секция синхронна (между readIndex и writeIndex нет
      // await): атомарна в пределах одного тика и не перепутается с другим
      // писателем индекса.
      const index = readIndex();
      const now = new Date().toISOString();
      index.boards[String(result.boardId)] = {
        projectId, title: String(result.title ?? ''), approved: false, directorLinks: {}, createdAt: now, updatedAt: now,
      };
      writeIndex(index);
      return reply.code(201).send({ ...result, projectId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    } finally {
      dropStaged(staged);
    }
  });

  app.get('/v1/storyboard/boards/:boardId', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    try {
      const payload = await client.run('get_board', { boardId: request.params.boardId });
      return reply.code(200).send(boardView(request.params.boardId, entry, payload));
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.patch('/v1/storyboard/boards/:boardId', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    if (!body || typeof body !== 'object' || !body.changes || typeof body.changes !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    try {
      const payload = await client.run('update_board', {
        boardId: request.params.boardId, changes: body.changes,
        ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
      });
      // Критическая секция синхронна (см. комментарий о сериализации выше).
      const index = readIndex();
      if (index.boards[request.params.boardId]) {
        index.boards[request.params.boardId].title = String((payload.project as Record<string, unknown>)?.title ?? entry.title);
        index.boards[request.params.boardId].updatedAt = new Date().toISOString();
        writeIndex(index);
      }
      return reply.code(200).send(boardView(request.params.boardId, index.boards[request.params.boardId] ?? entry, payload));
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/approve', async (request: any, reply: any) => {
    if (!requireBridge(reply)) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    if (typeof request.body?.approved !== 'boolean') return reply.code(400).send({ code: 'INVALID_INPUT' });
    // Критическая секция синхронна: оба чтения индекса (здесь и в requireBoard)
    // — в одном тике цикла событий. Флаг approved не пересекается с
    // directorLinks: финальная запись prepare перечитывает индекс и сохраняет
    // его, поэтому параллельный approve prepare не затирает.
    const index = readIndex();
    index.boards[request.params.boardId] = { ...entry, approved: request.body.approved, updatedAt: new Date().toISOString() };
    writeIndex(index);
    return reply.code(200).send({ boardId: request.params.boardId, approved: index.boards[request.params.boardId].approved, updatedAt: index.boards[request.params.boardId].updatedAt });
  });

  app.get('/v1/storyboard/boards/:boardId/versions', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    try {
      return reply.code(200).send(await client.run('list_versions', { boardId: request.params.boardId }));
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.get('/v1/storyboard/boards/:boardId/export', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    try {
      const plan = await client.run('export_plan', { boardId: request.params.boardId });
      reply.header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="storyboard-${request.params.boardId}.json"`)
        .header('cache-control', 'no-store');
      return reply.send(plan);
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/shots', { bodyLimit: 1024 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    if (!body?.shot || typeof body.shot !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    try {
      const result = await client.run('add_shot', {
        boardId: request.params.boardId, shot: body.shot,
        ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      // Критическая секция синхронна (см. комментарий о сериализации выше):
      // обновляется только updatedAt, directorLinks не трогает.
      const index = readIndex();
      if (index.boards[request.params.boardId]) {
        index.boards[request.params.boardId].updatedAt = new Date().toISOString();
        writeIndex(index);
      }
      return reply.code(201).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.patch('/v1/storyboard/boards/:boardId/shots/:shotId', { bodyLimit: 1024 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    if (typeof request.params.shotId !== 'string' || !SHOT_KEY_RE.test(request.params.shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    const body = request.body;
    if (!body?.changes || typeof body.changes !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    try {
      const result = await client.run('update_shot', {
        boardId: request.params.boardId, shotId: request.params.shotId, changes: body.changes,
        ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(200).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/prompt', { bodyLimit: 512 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    const sections = body?.sections;
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return reply.code(400).send({ code: 'INVALID_INPUT' });
    const keys = Object.keys(sections as Record<string, unknown>);
    if (keys.length !== SECTION_KEYS.length || !SECTION_KEYS.every((key) => keys.includes(key))) return reply.code(400).send({ code: 'INVALID_PROMPT_SECTIONS' });
    for (const key of SECTION_KEYS) {
      const value = (sections as Record<string, unknown>)[key];
      if (typeof value !== 'string' || !value.trim() || value.length > 20000) return reply.code(400).send({ code: 'INVALID_PROMPT_SECTION' });
    }
    if (typeof body.shotId !== 'string' || !SHOT_KEY_RE.test(body.shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    if (typeof body.expectedBasis !== 'string' || !HEX64_RE.test(body.expectedBasis)) return reply.code(400).send({ code: 'INVALID_PROMPT_BASIS' });
    try {
      const result = await client.run('set_prompt', {
        boardId: request.params.boardId, shotId: body.shotId, sections, expectedBasis: body.expectedBasis,
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(200).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/save-plan', { bodyLimit: 2 * 1024 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    if (!body?.extraction || typeof body.extraction !== 'object' || !body.bindings || typeof body.bindings !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    try {
      const result = await client.run('save_plan', {
        boardId: request.params.boardId, extraction: body.extraction, bindings: body.bindings,
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(200).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/assets', { bodyLimit: 1024 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    if (!body || typeof body !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    if (body.box !== undefined && (!Array.isArray(body.box) || body.box.length !== 4 || body.box.some((value: unknown) => !Number.isInteger(value)))) return reply.code(400).send({ code: 'INVALID_CROP_BOX' });
    try {
      const result = await client.run('crop_asset', { boardId: request.params.boardId, ...body });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(201).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.patch('/v1/storyboard/boards/:boardId/assets/:assetId', { bodyLimit: 256 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    if (!body?.changes || typeof body.changes !== 'object') return reply.code(400).send({ code: 'INVALID_INPUT' });
    try {
      const result = await client.run('update_asset', {
        boardId: request.params.boardId, assetId: request.params.assetId, changes: body.changes,
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(200).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/shots/:shotId/detail-reference', { bodyLimit: Math.ceil(config ? config.maxImageBytes * 1.4 : 16 * 1024 * 1024) + 65536 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    if (typeof request.params.shotId !== 'string' || !SHOT_KEY_RE.test(request.params.shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    const body = request.body;
    const image = body?.image as Record<string, unknown> | undefined;
    const inspected = inspectImage(image?.contentBase64, config!.maxImageBytes, config!.maxImagePixels);
    if (inspected.code || !inspected.bytes || !inspected.ext) return reply.code(400).send({ code: inspected.code ?? 'SB_IMAGE_INVALID' });
    let staged: string | null = null;
    try {
      staged = await stageImage(inspected.bytes, inspected.ext);
      const result = await client.run('import_detail_reference', {
        boardId: request.params.boardId, imageFile: staged,
        ...(typeof body.name === 'string' ? { name: body.name } : {}), role: body.role,
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(201).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    } finally {
      dropStaged(staged);
    }
  });

  app.post('/v1/storyboard/boards/:boardId/shots/:shotId/keyframes/select', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    if (typeof request.params.shotId !== 'string' || !SHOT_KEY_RE.test(request.params.shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    const body = request.body;
    if (!BOARD_ID_RE.test(String(body?.sourceAssetId ?? '')) || !BOARD_ID_RE.test(String(body?.selectedAssetId ?? ''))) return reply.code(400).send({ code: 'INVALID_ASSET_ID' });
    try {
      const result = await client.run('select_keyframe', {
        boardId: request.params.boardId, shotId: request.params.shotId,
        sourceAssetId: body.sourceAssetId, selectedAssetId: body.selectedAssetId,
        ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
      });
      const hashes = await refreshHashes(client, request.params.boardId);
      return reply.code(200).send({ ...result, ...hashes, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/director-link', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    if (!requireBridge(reply)) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const boardId = String(request.params.boardId);
    const body = request.body;
    const shotKey = body?.shotKey;
    if (typeof shotKey !== 'string' || !SHOT_KEY_RE.test(shotKey)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    const links: DirectorLink = {};
    for (const [field, key] of [['directorShotId', 'shotId'], ['directorJobId', 'jobId']] as const) {
      const value = body[field];
      if (value === undefined) continue;
      if (value === null) continue;
      if (typeof value !== 'string' || !UUID_RE.test(value)) return reply.code(400).send({ code: 'INVALID_DIRECTOR_LINK' });
      links[key] = value;
    }
    // Сериализация под той же блокировкой доски, что и prepare: запись
    // ссылки не может выполниться в окне выполняющегося prepare и быть
    // затёрта его финальной записью directorLinks (даже для того же
    // shotKey). Индекс перечитывается ВНУТРИ блокировки: слияние идёт с
    // актуальными ссылками, поэтому ответ 200 совпадает с итоговым
    // состоянием. Критическая секция синхронна (без await): порядок
    // «доска → индекс» не нарушается, взаимных блокировок нет; исключение
    // внутри секции не оставляет цепочку доски зависшей — следующий
    // запрос выполняется.
    return withBoardLock(boardId, async () => {
      const index = readIndex();
      const current = index.boards[boardId];
      if (!current) return reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'Board is not linked to any Director project.' });
      const existing = current.directorLinks[shotKey];
      const merged: DirectorLink = { ...existing, ...links };
      // Согласованность digest при явной смене привязки: digest в ссылке —
      // сертификат авто-созданной задачи prepare («эта jobId-задача создана
      // для этого shotKey с этим контентом доски» и привязана к шоту
      // каталога, записанному рядом). Spread слияния сам по себе сохраняет
      // старый digest; если клиент ЯВНО сменил jobId или shotId на другое
      // значение, старый сертификат описывал ДРУГУЮ пару (задачу/шот) и не
      // может оставаться привязанным: иначе план серии (planStoryboardSeries)
      // посчитал новую произвольную задачу прежней и вернул бы
      // skip-existing. null/отсутствие поля — «не менять» (контракт выше):
      // смена происходит только когда поле передано и отличается от
      // сохранённого, поэтому корректный повтор без смены ссылки digest
      // сохраняет (идемпотентность подготовки не ломается).
      const jobRebound = links.jobId !== undefined && links.jobId !== existing?.jobId;
      const shotRebound = links.shotId !== undefined && links.shotId !== existing?.shotId;
      if ((jobRebound || shotRebound) && merged.digest !== undefined) delete merged.digest;
      if (!merged.shotId && !merged.jobId) delete current.directorLinks[shotKey];
      else current.directorLinks[shotKey] = merged;
      current.updatedAt = new Date().toISOString();
      writeIndex(index);
      return reply.code(200).send({ boardId, directorLinks: current.directorLinks });
    });
  });

  app.post('/v1/storyboard/boards/:boardId/probe', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    try {
      const result = await client.run('probe', { context: client.llmContext() }, { timeoutMs: config!.opTimeoutMs });
      return reply.code(200).send(result);
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/analyse', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const overwrite = request.body?.overwriteApproved === true;
    if (entry.approved && !overwrite) return reply.code(409).send({ code: 'BOARD_APPROVED_CONFIRM_REQUIRED', message: 'The board is approved; pass overwriteApproved explicitly to re-analyse it.' });
    try {
      const operationId = startOperation('analyse', request.params.boardId, undefined, 'analyse', {
        boardId: request.params.boardId, context: client.llmContext(),
      });
      return reply.code(202).send({ operationId, boardId: request.params.boardId, kind: 'analyse' });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.post('/v1/storyboard/boards/:boardId/shots/:shotId/write', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    if (typeof request.params.shotId !== 'string' || !SHOT_KEY_RE.test(request.params.shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    try {
      const operationId = startOperation('write', request.params.boardId, request.params.shotId, 'write_prompt', {
        boardId: request.params.boardId, shotId: request.params.shotId, context: client.llmContext(),
      });
      return reply.code(202).send({ operationId, boardId: request.params.boardId, kind: 'write', shotId: request.params.shotId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.get('/v1/storyboard/operations/:operationId', async (request: any, reply: any) => {
    if (!requireBridge(reply)) return reply;
    const operation = operations.get(String(request.params.operationId));
    if (!operation) return reply.code(404).send({ code: 'NOT_FOUND' });
    return reply.code(200).send({
      operationId: operation.id, kind: operation.kind, boardId: operation.boardId,
      ...(operation.shotId ? { shotId: operation.shotId } : {}),
      state: operation.state, ...(operation.progress ? { progress: operation.progress } : {}),
      ...(operation.result ? { result: operation.result } : {}),
      ...(operation.error ? { error: operation.error } : {}),
      createdAt: operation.createdAt, ...(operation.startedAt ? { startedAt: operation.startedAt } : {}),
      ...(operation.finishedAt ? { finishedAt: operation.finishedAt } : {}),
    });
  });

  app.post('/v1/storyboard/operations/:operationId/cancel', async (request: any, reply: any) => {
    if (!requireBridge(reply)) return reply;
    const operation = operations.get(String(request.params.operationId));
    if (!operation) return reply.code(404).send({ code: 'NOT_FOUND' });
    if (operation.state !== 'queued' && operation.state !== 'running') return reply.code(409).send({ code: 'OPERATION_ALREADY_TERMINAL', state: operation.state });
    operation.controller.abort();
    return reply.code(200).send({ operationId: operation.id, state: operation.state === 'running' ? 'cancelling' : 'cancelled' });
  });

  app.post('/v1/storyboard/boards/:boardId/assemble', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const body = request.body;
    const shotIds = body?.shotIds;
    if (shotIds !== undefined && (!Array.isArray(shotIds) || shotIds.length === 0 || shotIds.some((value) => typeof value !== 'string' || !SHOT_KEY_RE.test(value)))) return reply.code(400).send({ code: 'INVALID_SHOT_IDS' });
    try {
      const result = await client.run('assemble', {
        boardId: request.params.boardId, ...(shotIds ? { shotIds } : {}),
      }, { timeoutMs: config!.opTimeoutMs });
      return reply.code(201).send({ ...result, boardId: request.params.boardId });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.get('/v1/storyboard/boards/:boardId/assets/:assetId', async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    try {
      const result = await client.run('read_asset', { boardId: request.params.boardId, assetId: request.params.assetId });
      const bytes = Buffer.from(String(result.base64 ?? ''), 'base64');
      return reply.header('content-type', 'image/png').header('cache-control', 'no-store')
        .header('content-length', String(bytes.length)).send(bytes);
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  app.get('/v1/storyboard/boards/:boardId/assembly/film', async (request: any, reply: any) => {
    if (!requireBridge(reply)) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    // Путь к файлу сборки берётся из project.json самого каталога данных и
    // проверяется на вхождение; наружу адрес не отдаётся.
    try {
      const projectPath = resolve(config!.dataDir, 'projects', request.params.boardId, 'project.json');
      const project = JSON.parse(readFileSync(projectPath, 'utf8')) as { assembly?: { output?: string } };
      const output = project.assembly?.output;
      if (!output || !isAbsolute(output)) return reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'No assembled film exists yet.' });
      const resolved = resolve(output);
      if (!resolved.startsWith(resolve(config!.dataDir) + '/') || !existsSync(resolved)) return reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'No assembled film exists yet.' });
      const bytes = readFileSync(resolved);
      return reply.header('content-type', 'video/mp4').header('cache-control', 'no-store')
        .header('content-length', String(bytes.length))
        .header('content-disposition', `attachment; filename="storyboard-film-${request.params.boardId}.mp4"`)
        .send(bytes);
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    }
  });

  // ——— подготовка плана/серии через реальную очередь Director ———
  //
  // Явное создание задач: только awaiting_approval, только после проверки
  // актуальных prompt.basis и ссылок; НИКАКИХ автоматических approve и
  // никаких прямых отправок в ComfyUI. Привязка — строго к projectId доски,
  // отдельная сцена этой доски, новые шоты каталога текущие не портят.
  //
  // Сериализация: весь запрос под блокировкой доски (withBoardLock) в
  // пределах одного процесса API — параллельные prepare одной доски не
  // дублируют сцену/шоты (поиск по заголовку не атомарен) и не теряют
  // directorLinks. POST director-link сериализован ТОЙ ЖЕ блокировкой
  // доски: финальная запись ссылок ниже не может затереть подтверждённую
  // ссылку, возникшую в окне этой подготовки. Межпроцессной защиты нет
  // (см. docs/storyboard-agent.md).

  app.post('/v1/storyboard/boards/:boardId/prepare', { bodyLimit: 1024 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const boardId = String(request.params.boardId);
    const body = request.body ?? {};
    if (body.projectId !== undefined && (typeof body.projectId !== 'string' || body.projectId !== entry.projectId)) {
      return reply.code(409).send({ code: 'SB_PROJECT_MISMATCH', message: 'Board is linked to another Director project.' });
    }
    const director = options.director;
    if (!director) return reply.code(503).send({ code: 'STORYBOARD_DIRECTOR_UNAVAILABLE', message: 'Director queue storage is not available.' });
    return withBoardLock(boardId, async () => {
      try {
        // Индекс перечитывается ВНУТРИ блокировки: параллельный prepare той же
        // доски мог уже обновить directorLinks; планирование берёт свежие ссылки.
        const freshEntry = readIndex().boards[boardId];
        if (!freshEntry) return reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'Board is not linked to any Director project.' });
      const payload = await client.run('get_board', { boardId });
      const project = (payload.project ?? {}) as Record<string, any>;
      const basisByShot = (payload.basisByShot ?? {}) as Record<string, string | null>;
      const currentHash = computeInputHash(project, basisByShot);
      if (typeof body.expectedInputHash === 'string' && body.expectedInputHash !== currentHash) {
        return reply.code(409).send({ code: 'STALE_INPUT', message: 'Board changed since read; reload and prepare again.' });
      }
      const shots = (Array.isArray(project.shots) ? project.shots : []) as Array<Record<string, any>>;
      if (!shots.length) return reply.code(409).send({ code: 'SB_REJECTED', message: 'Board has no shots to prepare.' });
      // shotIds: отсутствие/пустой массив — все планы доски; иначе СТРОГО
      // массив ключей SHnnn. Неверные элементы больше не молча отбрасываются
      // (раньше shotIds:['мусор'] тихо готовило всю доску вместо ошибки).
      if (body.shotIds !== undefined && (!Array.isArray(body.shotIds)
        || (body.shotIds as unknown[]).some((key) => typeof key !== 'string' || !SHOT_KEY_RE.test(key)))) {
        return reply.code(400).send({ code: 'INVALID_INPUT', message: 'shotIds must be an array of SHnnn keys.' });
      }
      const providedKeys: string[] = Array.isArray(body.shotIds) ? [...new Set(body.shotIds as string[])] : [];
      const selectedKeys: string[] = providedKeys.length ? providedKeys : shots.map((shot) => String(shot.id));
      if (!selectedKeys.length) return reply.code(400).send({ code: 'INVALID_INPUT', message: 'shotIds must be SHnnn keys.' });
      const unknown = selectedKeys.filter((key) => !shots.some((shot) => String(shot.id) === key));
      if (unknown.length) return reply.code(404).send({ code: 'SB_NOT_FOUND', message: `Shots are not on this board: ${unknown.join(', ')}` });

      // Планирование серии — ПЕРЕД мутациями: сцена/шоты/импорты референсов
      // создаются только для реально готовых планов (create-job). not-ready,
      // skip-existing и waiting не плодят мусор в каталоге; повтор идемпотентен.
      const sceneTitle = storyboardSceneTitle(boardId);
      const boardAssets = (Array.isArray(project.assets) ? project.assets : []) as Array<Record<string, any>>;
      // Contour previous_shot is enabled only by the server environment variable;
      // otherwise the series honestly waits (the reason is set by the executor).
      const motionEnabled = process.env.QWEN_STORYBOARD_MOTION === '1';
      // Dependency previous_shot: a ready take with actual video dimensions;
      // a «non-working» link (without dimensions) is not counted as a dependency.
      // Full verification (currentTake, project, type, sha256, canvas, tail)
      // is performed by the executor at job creation time.
      const takeReady = (shotKey: string): boolean => {
        const shot = shots.find((item) => String(item.id) === shotKey);
        return Boolean(Array.isArray(shot?.runs) && shot.runs.some((run: Record<string, any>) =>
          run.completed && run.hasOutput && Number(run.width) > 0 && Number(run.height) > 0));
      };
      // Current take of the plan from the bridge snapshot: currentTake exists
      // only when store.current_take has a real output and the current basis
      // (opaque assetVersionId + durationS; paths/hashes are not disclosed).
      const currentTakeOf = (shotKey: string): { runId: string; assetVersionId: string; durationS: number; width: number; height: number } | null => {
        const shot = shots.find((item) => String(item.id) === shotKey);
        const take = shot?.currentTake as Record<string, any> | undefined;
        if (!take || take.current !== true || typeof take.assetVersionId !== 'string' || !take.assetVersionId) return null;
        const runs = (Array.isArray(shot?.runs) ? shot.runs : []) as Array<Record<string, any>>;
        const run = runs.find((item) => item.selected) ?? [...runs].reverse().find((item) => item.completed && item.hasOutput);
        if (!run) return null;
        return {
          runId: String(run.runId ?? ''),
          assetVersionId: take.assetVersionId,
          durationS: Number(take.durationS) || 0,
          width: Number(run.width) || 0,
          height: Number(run.height) || 0,
        };
      };
      const prepInputs: PrepShotInput[] = shots.map((shot, shotIndex) => ({
        shotKey: String(shot.id),
        title: String(shot.title ?? shot.id),
        durationSeconds: Number(shot.duration_s) || 0,
        width: Number(shot.width) || 0,
        height: Number(shot.height) || 0,
        continuationMode: (shot.continuation as Record<string, any> | null | undefined)?.mode ?? null,
        sections: ((shot.prompt as Record<string, any> | null | undefined)?.sections ?? null) as Record<string, string> | null,
        promptBasis: ((shot.prompt as Record<string, any> | null | undefined)?.basis ?? null) as string | null,
        boardBasis: basisByShot[String(shot.id)] ?? null,
        referenceAssetIds: (Array.isArray(shot.reference_asset_ids) ? shot.reference_asset_ids : []).map((id: unknown) => String(id)),
        referencesOnBoard: (Array.isArray(shot.reference_asset_ids) ? shot.reference_asset_ids : []).every((id: unknown) => boardAssets.some((asset) => String(asset.id) === String(id))),
        // The digest takes into account the current runId and assetVersionId
        // of the previous take: a change of the previous take is a new job version.
        previousTake: (() => {
          if ((shot.continuation as Record<string, any> | null | undefined)?.mode !== 'previous_shot' || shotIndex === 0) return null;
          const prevTake = currentTakeOf(String(shots[shotIndex - 1].id));
          return prevTake ? { runId: prevTake.runId, assetVersionId: prevTake.assetVersionId } : null;
        })(),
      }));
      const items = planStoryboardSeries(prepInputs, boardId, freshEntry.projectId, sceneTitle, freshEntry.directorLinks ?? {}, takeReady);
      const readyKeys = items
        .filter((item) => selectedKeys.includes(item.shotKey) && item.state === 'create-job')
        .map((item) => item.shotKey);

      const results: Array<Record<string, unknown>> = [];
      const updatedLinks: Record<string, DirectorLink> = { ...(freshEntry.directorLinks ?? {}) };

      // Мутации каталога — только при наличии готового плана.
      let sceneId = '';
      let projectInfo: Record<string, any> | null = null;
      const shotIdByKey: Record<string, string> = {};
      const assetMap = new Map<string, { assetVersionId: string; filename: string }>();
      if (readyKeys.length) {
        // Отдельная сцена этой доски в текущем проекте Director.
        projectInfo = await director.getProject(freshEntry.projectId);
        if (!projectInfo) return reply.code(404).send({ code: 'PROJECT_NOT_FOUND' });
        const scenes = (Array.isArray(projectInfo.scenes) ? projectInfo.scenes : []) as Array<Record<string, any>>;
        let scene = scenes.find((item) => item.title === sceneTitle);
        if (!scene) scene = await director.createScene(freshEntry.projectId, sceneTitle);
        sceneId = String(scene.sceneId ?? scene.id ?? '');
        if (!sceneId) return reply.code(500).send({ code: 'SB_INTERNAL', message: 'Scene lookup failed.' });
        const sceneShots = (Array.isArray(scene.shots) ? scene.shots : []) as Array<Record<string, any>>;

        // Шоты каталога: только готовые планы; существующие по тому же
        // заголовку переиспользуются (идемпотентность повторной подготовки).
        for (const key of readyKeys) {
          const existing = sceneShots.find((item) => String(item.title) === key);
          if (existing) { shotIdByKey[key] = String(existing.shotId ?? existing.id); continue; }
          const boardShot = shots.find((shot) => String(shot.id) === key)!;
          const created = await director.createShot(sceneId, key, Number(boardShot.duration_s) || 5);
          shotIdByKey[key] = String(created.id ?? created.shotId ?? '');
          if (!shotIdByKey[key]) return reply.code(500).send({ code: 'SB_INTERNAL', message: 'Shot creation failed.' });
        }

        // Входы референсов только готовых планов: ассеты доски → CAS Director
        // с sha256 и attach к проекту; дедупликация — на стороне CAS (sha256).
        const neededAssetIds = new Set<string>();
        for (const key of readyKeys) {
          const boardShot = shots.find((shot) => String(shot.id) === key)!;
          for (const assetId of (Array.isArray(boardShot.reference_asset_ids) ? boardShot.reference_asset_ids : []).map((id: unknown) => String(id))) neededAssetIds.add(assetId);
        }
        for (const assetId of neededAssetIds) {
          const boardAsset = boardAssets.find((asset) => String(asset.id) === assetId);
          if (!boardAsset) return reply.code(409).send({ code: 'SB_ASSET_MISSING', message: `Board asset ${assetId} is missing.` });
          const read = await client.run('read_asset', { boardId, assetId });
          const bytes = Buffer.from(String(read.base64 ?? ''), 'base64');
          if (!bytes.length) return reply.code(409).send({ code: 'SB_ASSET_MISSING', message: `Board asset ${assetId} is empty.` });
          const sha = sha256Hex(bytes);
          if (typeof boardAsset.sha256 === 'string' && boardAsset.sha256 !== sha) {
            return reply.code(409).send({ code: 'SB_ASSET_STALE', message: `Asset ${assetId} bytes changed since board read.` });
          }
          const mime = detectImageMime(bytes);
          if (!mime) return reply.code(400).send({ code: 'SB_ASSET_UNSUPPORTED', message: 'Board references must be PNG or JPEG.' });
          const logicalName = `storyboard-${boardId.slice(0, 8)}-${assetId.slice(0, 8)}${mime === 'image/png' ? '.png' : '.jpg'}`;
          const imported = await director.importAsset(logicalName, bytes, sha, mime, 'storyboard-prepare');
          const assetVersionId = String(imported.assetVersionId ?? '');
          if (!assetVersionId) return reply.code(500).send({ code: 'SB_INTERNAL', message: 'Asset import failed.' });
          if (director.attachProjectAsset) await director.attachProjectAsset(freshEntry.projectId, assetVersionId, 'reference', logicalName, 'storyboard-prepare');
          assetMap.set(assetId, { assetVersionId, filename: logicalName });
        }
      }

      for (const item of items) {
        if (!selectedKeys.includes(item.shotKey)) continue;
        const existingLink = updatedLinks[item.shotKey];
        if (item.state !== 'create-job') {
          let reason = item.reason ?? null;
          const reasonShot = shots.find((shot) => String(shot.id) === item.shotKey);
          if (item.state === 'waiting-previous' && !motionEnabled
            && (reasonShot?.continuation as Record<string, any> | null | undefined)?.mode === 'previous_shot') {
            reason = 'Продолжение previous_shot выключено в API: задайте QWEN_STORYBOARD_MOTION=1 и подготовьте снова.';
          }
          results.push({ shotKey: item.shotKey, state: item.state, reason, jobId: existingLink?.jobId ?? null });
          continue;
        }
        const boardShot = shots.find((shot) => String(shot.id) === item.shotKey)!;
        const prompt = (boardShot.prompt ?? {}) as Record<string, any>;
        const shotWidth = Number(boardShot.width); const shotHeight = Number(boardShot.height);
        const refs = (Array.isArray(boardShot.reference_asset_ids) ? boardShot.reference_asset_ids : []).map((id: unknown) => {
          const mapped = assetMap.get(String(id))!;
          return { assetVersionId: mapped.assetVersionId, filename: mapped.filename, type: 'image', role: 'picture' };
        });
        // previous_shot: проводка только с ТЕКУЩИМ готовым тейком предыдущего
        // плана (реально импортированное видео проекта); без него — честное
        // ожидание с ясной причиной, тайно обычным референсом не делаем.
        let previousShot: { fileName: string; width: number; height: number; contextLength: 22 | 5 } | null = null;
        let previousVideoRef: { assetVersionId: string; filename: string; type: 'video'; role: 'video' } | null = null;
        if ((boardShot.continuation as Record<string, any> | null | undefined)?.mode === 'previous_shot') {
          const wait = (reason: string) => { results.push({ shotKey: item.shotKey, state: 'waiting-previous', reason, jobId: null }); };
          if (!motionEnabled) {
            wait('Продолжение previous_shot выключено в API: задайте QWEN_STORYBOARD_MOTION=1 и подготовьте снова.');
            continue;
          }
          const index = shots.findIndex((shot) => String(shot.id) === item.shotKey);
          const prevTake = index > 0 ? currentTakeOf(String(shots[index - 1].id)) : null;
          if (!prevTake) {
            wait('Предыдущий план ещё без готового текущего тейка (импортированного видео проекта): серия ждёт его рендера или импорта.');
            continue;
          }
          if (!(prevTake.durationS > 0)) {
            wait('Предыдущий тейк без длительности: серия ждёт тейк с известной длительностью.');
            continue;
          }
          // Хвост: 22 кадра (шов почти в шов) или 5; если тейк короче — ждать.
          const prevFrames = Math.round(prevTake.durationS * 24);
          const contextLength: 22 | 5 | 0 = prevFrames >= 22 ? 22 : prevFrames >= 5 ? 5 : 0;
          if (!contextLength) {
            wait('Предыдущий тейк короче хвоста в 5 кадров (24 fps): шов не замкнуть, серия ждёт более длинного тейка.');
            continue;
          }
          // Холст: тот же, что у шота, или вдвое больше (выход Steppe ×2).
          const sameCanvas = prevTake.width === shotWidth && prevTake.height === shotHeight;
          const doubleCanvas = prevTake.width === shotWidth * 2 && prevTake.height === shotHeight * 2;
          if (!prevTake.width || !prevTake.height || (!sameCanvas && !doubleCanvas)) {
            wait(`Размеры предыдущего тейка ${prevTake.width || '?'}×${prevTake.height || '?'} не совпадают с холстом шота ${shotWidth}×${shotHeight} (нужен тот же холст или вдвое больше).`);
            continue;
          }
          // Проверка в проекте Director: принадлежность, тип видео, sha256.
          try {
            const projectAssets = await director.listAssets(freshEntry.projectId);
            if (!Array.isArray(projectAssets) || !projectAssets.some((asset) => String(asset.id) === prevTake.assetVersionId)) {
              wait('Ассет предыдущего тейка отсутствует в проекте Director: импортируйте тейк заново.');
              continue;
            }
            const asset = await director.getAsset(prevTake.assetVersionId);
            if (!asset) { wait('Ассет предыдущего тейка не найден в хранилище: импортируйте тейк заново.'); continue; }
            if (!String(asset.mime_type ?? '').startsWith('video/')) { wait('Ассет предыдущего тейка не является видео: previous_shot не провести.'); continue; }
            if (!/^[0-9a-f]{64}$/.test(String(asset.sha256 ?? ''))) { wait('У предыдущего тейка нет проверенного sha256: серия ждёт.'); continue; }
          } catch {
            wait('Не удалось проверить предыдущий тейк в проекте: серия ждёт.');
            continue;
          }
          // Файл-заполнитель в графе; воркер скачивает байты тейка и
          // загружает их в каталог входных файлов ComfyUI, после чего
          // injectH3Inputs подставляет имя файла у LoadVideo 40 при submit.
          previousShot = { fileName: continuationVideoName(boardId, prevTake.runId), width: prevTake.width, height: prevTake.height, contextLength };
          // Строго после картинок: реальное видео проекта (type video, role video).
          previousVideoRef = { assetVersionId: prevTake.assetVersionId, filename: `previous-take-${prevTake.runId}.mp4`, type: 'video', role: 'video' };
        }
        let built;
        try {
          built = buildStoryboardH3Ref2AVGraph({
            sections: prompt.sections as Record<string, string>,
            width: Number(boardShot.width), height: Number(boardShot.height),
            durationSeconds: Number(boardShot.duration_s),
            refImageNames: refs.map((reference) => reference.filename),
            seed: STORYBOARD_PREP_SEED,
            filenamePrefix: `qwendirector/storyboard/${boardId.slice(0, 8)}/${item.shotKey}`,
            ...(previousShot ? { previousShot } : {}),
          });
        } catch (error) {
          results.push({ shotKey: item.shotKey, state: 'failed', reason: (error as Error).message, jobId: null });
          continue;
        }
        const jobBody = {
          project: String(projectInfo?.name ?? 'Director'),
          scene: sceneTitle, shot: item.shotKey,
          projectId: freshEntry.projectId, sceneId, shotId: shotIdByKey[item.shotKey],
          idempotencyKey: item.jobKey,
          storyboard: {
            boardId, shotKey: item.shotKey,
            basis: String(prompt.basis ?? ''),
            revision: typeof project.revision === 'number' ? project.revision : null,
            sections: prompt.sections,
          },
          adapterId: 'comfyui',
          workflow: built.graph,
          workflowReferenceBindings: built.referenceBindings,
          // Картинки, затем (только previous_shot) одно видео предыдущего тейка.
          references: previousVideoRef ? [...refs, previousVideoRef] : refs,
          width: shotWidth, height: shotHeight,
          length: built.length, seed: STORYBOARD_PREP_SEED,
        };
        try {
          const job = await director.createDirectorJob(jobBody);
          const jobId = String(job.jobId ?? '');
          updatedLinks[item.shotKey] = { shotId: shotIdByKey[item.shotKey], jobId, digest: item.digest };
          results.push({ shotKey: item.shotKey, state: String(job.state ?? 'awaiting_approval'), jobId: jobId || null, replayed: Boolean(job.replayed), length: built.length });
        } catch (error) {
          results.push({ shotKey: item.shotKey, state: 'failed', reason: (error as Error).message, jobId: null });
        }
      }

      // Финальная запись ссылок: индекс перечитывается СВЕЖИМ внутри
      // withIndexLock; замена directorLinks ЦЕЛИКОМ безопасна, потому что
      // единственный другой писатель ссылок (POST director-link)
      // сериализован той же блокировкой доски и за время этой подготовки
      // физически не может записать ссылку, которая здесь потерялась бы.
      // Остальные писатели индекса directorLinks не трогают.
      await withIndexLock(() => {
        const index = readIndex();
        if (index.boards[boardId]) {
          index.boards[boardId].directorLinks = updatedLinks;
          index.boards[boardId].updatedAt = new Date().toISOString();
          writeIndex(index);
        }
      });
      const hashes = await refreshHashes(client, boardId);
      return reply.code(200).send({ boardId, projectId: freshEntry.projectId, sceneId, sceneTitle, items: results, ...hashes });
      } catch (error) {
        sendBridgeError(reply, error);
        return reply;
      }
    });
  });

  // ——— обратный путь — готовый ролик проекта → тейк доски ———
  //
  // Только по проверенному ID assetVersionId: сервер проверяет принадлежность
  // проекту и CAS-хеш, клиентские пути/URL не принимаются; ffprobe локальный,
  // без сети; запись на диск в каталоге доски — средствами моста; настоящий
  // current_take с basis upstream, sha256 и provenance; дубликаты и stale
  // защищены. Импорт своего готового ролика работает даже без AI/ComfyUI.

  app.post('/v1/storyboard/boards/:boardId/shots/:shotId/import-take', { bodyLimit: 64 * 1024 }, async (request: any, reply: any) => {
    const client = requireBridge(reply);
    if (!client) return reply;
    const entry = requireBoard(reply, request.params.boardId);
    if (!entry) return reply;
    const boardId = String(request.params.boardId);
    const shotId = String(request.params.shotId);
    if (!SHOT_KEY_RE.test(shotId)) return reply.code(400).send({ code: 'INVALID_SHOT_ID' });
    const director = options.director;
    if (!director) return reply.code(503).send({ code: 'STORYBOARD_DIRECTOR_UNAVAILABLE', message: 'Director asset storage is not available.' });
    const body = request.body ?? {};
    const assetVersionId = body.assetVersionId;
    if (typeof assetVersionId !== 'string' || !UUID_RE.test(assetVersionId)) return reply.code(400).send({ code: 'INVALID_ASSET_VERSION_ID' });
    let staged: string | null = null;
    try {
      // 1. Принадлежность проекту проверяет сервер, а не клиент.
      const projectAssets = await director.listAssets(entry.projectId);
      if (!Array.isArray(projectAssets) || !projectAssets.some((asset) => String(asset.id) === assetVersionId)) {
        return reply.code(404).send({ code: 'ASSET_NOT_IN_PROJECT', message: 'Asset does not belong to this project.' });
      }
      const asset = await director.getAsset(assetVersionId);
      if (!asset) return reply.code(404).send({ code: 'ASSET_NOT_FOUND' });
      const mimeType = String(asset.mime_type ?? '');
      if (!mimeType.startsWith('video/')) return reply.code(400).send({ code: 'SB_IMPORT_NOT_VIDEO', message: 'Pick a video result of this project.' });
      const sizeBytes = Number(asset.byte_size ?? 0);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_IMPORT_TAKE_BYTES) {
        return reply.code(400).send({ code: 'SB_IMPORT_TOO_LARGE', message: `Video must be between 1 byte and ${Math.floor(MAX_IMPORT_TAKE_BYTES / (1024 * 1024))} MiB.` });
      }
      // 2. Байты из CAS + сверка хеша: подменить путь/чужой output нельзя.
      const bytes = await director.readAssetBytes(String(asset.storage_key ?? ''), MAX_IMPORT_TAKE_BYTES);
      if (bytes.length !== sizeBytes || sha256Hex(bytes) !== String(asset.sha256 ?? '')) {
        return reply.code(409).send({ code: 'SB_IMPORT_HASH_MISMATCH', message: 'Asset bytes do not match the CAS record.' });
      }
      // 3. Stale-защита (ограниченная): если клиент вернул expectedInputHash,
      // доска не должна измениться с момента чтения. Хеш НЕ покрывает импорт
      // тейков (мост пишет без смены ревизии) — см. шапку файла.
      const payload = await client.run('get_board', { boardId });
      const project = (payload.project ?? {}) as Record<string, any>;
      const basisByShot = (payload.basisByShot ?? {}) as Record<string, string | null>;
      const currentHash = computeInputHash(project, basisByShot);
      if (typeof body.expectedInputHash === 'string' && body.expectedInputHash !== currentHash) {
        return reply.code(409).send({ code: 'STALE_INPUT', message: 'Board changed since read; reload and import again.' });
      }
      if (!(Array.isArray(project.shots) && project.shots.some((shot: Record<string, any>) => String(shot.id) === shotId))) {
        return reply.code(404).send({ code: 'SB_NOT_FOUND', message: 'Shot is not on this board.' });
      }
      // 4. Локальный ffprobe без сети: размеры/длительность/аудио.
      // Асинхронно: цикл событий API не блокируется. Байты ролика (до 512 MiB)
      // буферизуются в памяти до сверки CAS-хеша — это осознанный предел
      // формата хранилища, зафиксирован в docs/storyboard-agent.md.
      const stagingDir = resolve(config!.dataDir, 'input', 'staging');
      mkdirSync(stagingDir, { recursive: true });
      staged = resolve(stagingDir, `${randomUUID()}.mp4`);
      await writeFileAsync(staged, bytes);
      const probe = await probeVideoLocally(staged);
      if (probe.error) return reply.code(400).send({ code: probe.error, message: 'Local ffprobe rejected the video.' });
      // 5. Мост пишет файл в каталог доски и регистрирует current_take.
      const result = await client.run('import_take', {
        boardId, shotId, sourceFile: staged,
        sha256: String(asset.sha256), width: probe.width, height: probe.height,
        durationS: probe.durationS, hasAudio: Boolean(probe.hasAudio),
        assetVersionId, projectId: entry.projectId,
      });
      dropStaged(staged);
      staged = null;
      // Критическая секция под блокировкой индекса и синхронна: обновляется
      // только updatedAt (импорт тейка пишет через мост без смены ревизии),
      // directorLinks не трогает — запись не пересекается с prepare.
      await withIndexLock(() => {
        const index = readIndex();
        if (index.boards[boardId]) {
          index.boards[boardId].updatedAt = new Date().toISOString();
          writeIndex(index);
        }
      });
      const hashes = await refreshHashes(client, boardId);
      return reply.code(201).send({ boardId, shotId, ...result, ...hashes });
    } catch (error) {
      sendBridgeError(reply, error);
      return reply;
    } finally {
      dropStaged(staged);
    }
  });

  app.addHook('onClose', async () => { bridge?.dispose(); });
}
