/**
 * конфигурация интеграции Storyboard Agent (серверная, только env).
 *
 * Все настройки приходят ИСКЛЮЧИТЕЛЬНО из окружения сервера; клиент не передаёт
 * ни путей, ни URL, ни config, ни env, ни токенов. Значения никогда не логируются
 * и не возвращаются целиком: наружу уходят только булевы флаги конфигурации.
 *
 * Переменные:
 *   QWEN_STORYBOARD_ENABLED      — '1'/'true' включает функциональность; иначе
 *                                  все маршруты /v1/storyboard/* отвечают
 *                                  503 STORYBOARD_DISABLED (а /status — понятный статус).
 *   QWEN_STORYBOARD_ROOT         — абсолютный каталог upstream-расширения (импорт
 *                                  через sys.path; код не копируется).
 *   QWEN_STORYBOARD_PYTHON       — абсолютный путь к интерпретатору для моста.
 *   QWEN_STORYBOARD_DATA         — каталог данных вне Git; по умолчанию
 *                                  <репозиторий>/.data/storyboards.
 *   QWEN_STORYBOARD_URL          — OpenAI-совместимый сервер модели; разрешён
 *                                  ТОЛЬКО loopback http://127.0.0.1[:порт][/v1].
 *   QWEN_STORYBOARD_MODEL        — имя модели (используется и для vision, и для text).
 *   QWEN_STORYBOARD_API_KEY_ENV  — ИМЯ переменной окружения с ключом (не ключ!);
 *                                  opcionalно; значение в код/ответы не попадает.
 *   QWEN_STORYBOARD_TIMEOUT_MS   — таймаут долгой LLM-операции (по умолчанию 600000).
 *   QWEN_STORYBOARD_OP_TIMEOUT_MS — таймаут быстрой операции моста (по умолчанию 60000).
 *   QWEN_STORYBOARD_MAX_IMAGE_BYTES — лимит загружаемого PNG/JPEG (по умолчанию 12 MiB).
 */

import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type StoryboardConfig = {
  enabled: boolean;
  root: string;
  python: string;
  dataDir: string;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  opTimeoutMs: number;
  fastTimeoutMs: number;
  maxImageBytes: number;
  maxImagePixels: number;
  bridgeScript: string;
};

/** Коды проблем конфигурации — БЕЗ значений; только классификаторы. */
export type ConfigIssue = 'ROOT_MISSING' | 'PYTHON_MISSING' | 'DATA_DIR_INVALID' | 'BASE_URL_NOT_LOOPBACK' | 'MODEL_MISSING' | 'API_KEY_ENV_INVALID' | 'TIMEOUT_INVALID' | 'IMAGE_LIMIT_INVALID';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_DATA_DIR = resolve(REPO_ROOT, '.data/storyboards');
const BRIDGE_SCRIPT = resolve(REPO_ROOT, 'scripts/storyboard_bridge.py');
/** Лимит пикселей совпадает с лимитом импорта upstream (40 MP). */
export const STORYBOARD_MAX_PIXELS = 40_000_000;

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * URL модели: строго loopback. Разрешаются только http, host 127.0.0.1,
 * любой порт, путь /v1 (со слэшем или без); без учётных данных, query и фрагмента.
 */
export function validateLoopbackBaseUrl(raw: string | undefined): { url?: string; issue?: ConfigIssue } {
  if (!raw) return { issue: 'BASE_URL_NOT_LOOPBACK' };
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return { issue: 'BASE_URL_NOT_LOOPBACK' }; }
  if (parsed.protocol !== 'http:') return { issue: 'BASE_URL_NOT_LOOPBACK' };
  if (parsed.hostname !== '127.0.0.1') return { issue: 'BASE_URL_NOT_LOOPBACK' };
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return { issue: 'BASE_URL_NOT_LOOPBACK' };
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path !== '' && path !== '/v1') return { issue: 'BASE_URL_NOT_LOOPBACK' };
  return { url: parsed.toString().replace(/\/$/, '') };
}

/** Загрузка конфигурации; чистая функция (используется и в smoke). */
export function loadStoryboardConfig(env: NodeJS.ProcessEnv = process.env): { config?: StoryboardConfig; issues: ConfigIssue[] } {
  const enabled = env.QWEN_STORYBOARD_ENABLED === '1' || env.QWEN_STORYBOARD_ENABLED === 'true';
  const issues: ConfigIssue[] = [];
  if (!enabled) return { issues };
  const root = env.QWEN_STORYBOARD_ROOT ?? '';
  const python = env.QWEN_STORYBOARD_PYTHON ?? '';
  if (!isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory()) issues.push('ROOT_MISSING');
  if (!isAbsolute(python) || !existsSync(python) || !statSync(python).isFile()) issues.push('PYTHON_MISSING');
  const dataDirRaw = env.QWEN_STORYBOARD_DATA;
  let dataDir = DEFAULT_DATA_DIR;
  if (dataDirRaw !== undefined) {
    if (!isAbsolute(dataDirRaw)) issues.push('DATA_DIR_INVALID');
    else dataDir = dataDirRaw;
  }
  const base = validateLoopbackBaseUrl(env.QWEN_STORYBOARD_URL);
  if (base.issue) issues.push(base.issue);
  const model = env.QWEN_STORYBOARD_MODEL ?? '';
  if (!model.trim() || model.length > 200) issues.push('MODEL_MISSING');
  const apiKeyEnv = env.QWEN_STORYBOARD_API_KEY_ENV ?? '';
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) issues.push('API_KEY_ENV_INVALID');
  const opTimeoutMs = positiveInt(env.QWEN_STORYBOARD_TIMEOUT_MS, 600_000);
  const fastTimeoutMs = positiveInt(env.QWEN_STORYBOARD_OP_TIMEOUT_MS, 60_000);
  if (!Number.isSafeInteger(opTimeoutMs) || opTimeoutMs < 1000 || opTimeoutMs > 3_600_000) issues.push('TIMEOUT_INVALID');
  if (!Number.isSafeInteger(fastTimeoutMs) || fastTimeoutMs < 1000 || fastTimeoutMs > 600_000) issues.push('TIMEOUT_INVALID');
  const maxImageBytes = positiveInt(env.QWEN_STORYBOARD_MAX_IMAGE_BYTES, 12 * 1024 * 1024);
  if (maxImageBytes < 1024 || maxImageBytes > 64 * 1024 * 1024) issues.push('IMAGE_LIMIT_INVALID');
  return { config: issues.length ? undefined : {
    enabled: true,
    root,
    python,
    dataDir,
    baseUrl: base.url ?? '',
    model: model.trim(),
    apiKeyEnv,
    opTimeoutMs,
    fastTimeoutMs,
    maxImageBytes,
    maxImagePixels: STORYBOARD_MAX_PIXELS,
    bridgeScript: BRIDGE_SCRIPT,
  }, issues: [...new Set(issues)] };
}
