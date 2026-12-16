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
 * -GET /v1/storyboard/boards/:boardId возвращает {inputHash, revision}:
 *   клиент обязан вернуть их в мутациях (ожид. expectedInputHash), чтобы
 *   пережить reload и отклонить stale-запись (409 STALE_INPUT).
 *
 * GET /v1/storyboard/status
 *   200 {enabled:boolean, reason?:'STORYBOARD_DISABLED', configured:{root,python,data,baseUrl,model}:boolean,
 *        queue:{depth:number,running:boolean}, issues:string[] (только коды)}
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
 *   upstream-проекта). 200 {boardId,directorLinks}.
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
 *   cache-control: no-store); 404 SB_NOT_FOUND.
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
import { isAbsolute, resolve } from 'node:path';
import type { StoryboardConfig } from './storyboard-config.js';
import { loadStoryboardConfig } from './storyboard-config.js';
import { StoryboardBridgeClient, StoryboardBridgeError, bridgeErrorStatus } from './storyboard-bridge.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOARD_ID_RE = /^[0-9a-f]{32}$/;
const SHOT_KEY_RE = /^SH\d{3}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SECTION_KEYS = ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music'] as const;

type DirectorLink = { shotId?: string; jobId?: string };
type BoardIndexEntry = {
  projectId: string;
  title: string;
  approved: boolean;
  directorLinks: Record<string, DirectorLink>;
  createdAt: string;
  updatedAt: string;
};
type BoardIndex = { version: 1; boards: Record<string, BoardIndexEntry> };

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

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
}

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

/** Хеш входных данных доски: ревизия + шоты + референсы (защита от stale). */
export function computeInputHash(project: Record<string, unknown>, basisByShot: Record<string, string | null>): string {
  const shots = Array.isArray(project.shots) ? project.shots : [];
  const assets = Array.isArray(project.assets) ? project.assets : [];
  return sha256Hex(stableJson({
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
    })),
    assets: assets.map((asset: Record<string, unknown>) => ({ id: asset.id ?? null, sha256: asset.sha256 ?? null })),
  }));
}

// ——— Регистрация ———

type RouteOptions = {
  /** Проверка существования проекта Director (если хранилище доступно). */
  getProject?: (projectId: string) => Promise<unknown | null>;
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
    const temporary = indexPath() + '.tmp';
    writeFileSync(temporary, JSON.stringify(index, null, 2), 'utf8');
    renameSync(temporary, indexPath());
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

  const stageImage = (bytes: Buffer, ext: 'png' | 'jpg'): string => {
    const dir = resolve(config!.dataDir, 'input', 'staging');
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${randomUUID()}.${ext}`);
    writeFileSync(path, bytes);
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
      });
    }
    return reply.code(200).send({
      enabled: true,
      configured: { root: true, python: true, data: true, baseUrl: true, model: true },
      queue: bridge ? bridge.stats() : { depth: 0, running: false },
      issues: [],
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
        staged = stageImage(inspected.bytes, inspected.ext);
        params.imageFile = staged;
      }
      const result = await client.run('create_board', params);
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
      staged = stageImage(inspected.bytes, inspected.ext);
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
    const index = readIndex();
    const current = index.boards[request.params.boardId];
    const merged: DirectorLink = { ...current.directorLinks[shotKey], ...links };
    if (!merged.shotId && !merged.jobId) delete current.directorLinks[shotKey];
    else current.directorLinks[shotKey] = merged;
    current.updatedAt = new Date().toISOString();
    writeIndex(index);
    return reply.code(200).send({ boardId: request.params.boardId, directorLinks: current.directorLinks });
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

  app.addHook('onClose', async () => { bridge?.dispose(); });
}
