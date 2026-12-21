/**
 * чистое планирование серии «Подготовить план/серию» для доски
 * раскадровки. Без БД, без сети, без моста: всё проверяется в
 * scripts/smoke_storyboard_jobs.mjs. Решение о создании задачи Director
 * принимает исполнитель (роут), планировщик только раскладывает статусы.
 *
 * Правила:
 * - промпт готов ⇔ шесть непустых секций И актуальный basis (shot.prompt.basis
 *   совпадает с basisByShot[shot.id]); stale после правки не переиспользуется;
 * - ссылки: 1..9 референсов, все присутствуют на доске; теги <Picture N> в
 *   точном промпте не выходят за число ссылок;
 * - previous_shot без готового текущего тейка предыдущего плана честно ждёт
 *   ('waiting-previous'), независимые планы серии готовятся дальше;
 * - идемпотентность: digest = sha256 канонического JSON ВСЕХ смысловых
 *   полей (boardId, shotKey, basis, ссылки, вложенные секции промпта,
 *   предыдущий текущий runId/assetVersionId, projectId, сцена/шот каталога,
 *   canvas, длительность, seed). Каноническая сериализация сортирует ключи
 *   на каждом уровне: порядок ключей не влияет на digest, а любое изменение
 *   содержимого (в том числе текста секций и previousTake) — влияет;
 *   повтор с тем же digest пропускает существующую ссылку (готовые/ожидающие
 *   задачи не дублируются), другой digest — новая версия задачи, старая не
 *   переиспользуется;
 * - многошотовый detailed_description предревалидируется тем же H3-инспектором,
 *   что и создание задачи: текст без обязательных таймкодов честно
 *   отклоняется на планировании (invalid-prompt), а не в очереди.
 */
import { createHash } from 'node:crypto';
import { inspectH3Prompt } from '@qwendirector/contracts/prompt';
import { storyboardH3Length, validateStoryboardReferencePlan, composeStoryboardH3Prompt } from '@qwendirector/workflow-adapters/storyboard-graph';

export const STORYBOARD_PREP_SEED = 0;

/**
 * Каноническая сериализация для digest: ключи сортируются на КАЖДОМ уровне,
 * вложенные значения включаются целиком (в отличие от JSON.stringify со
 * списком ключей, который отбрасывает вложенные поля). Порядок ключей не
 * меняет результат; любое изменение содержимого — меняет.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export type PrepShotInput = {
  shotKey: string;
  title: string;
  durationSeconds: number;
  width: number;
  height: number;
  continuationMode?: string | null;
  sections?: Record<string, string> | null;
  promptBasis?: string | null;
  boardBasis?: string | null;
  referenceAssetIds: string[];
  /** Все ли referenceAssetIds присутствуют на доске. */
  referencesOnBoard: boolean;
  /**
   * Для previous_shot: текущий тейк предыдущего плана (runId + реальный
   * assetVersionId из provenance импорта). Участвует в digest: смена
   * предыдущего тейка — новая версия задачи.
   */
  previousTake?: { runId: string; assetVersionId: string } | null;
};

export type PrepLink = { shotId?: string; jobId?: string; digest?: string };

export type PrepItemState =
  | 'create-job'          // создать новую задачу (новый digest)
  | 'skip-existing'       // повтор: задача уже есть (любой штатный статус)
  | 'not-ready'           // промпт/basis не готовы
  | 'invalid-references'  // ссылки невалидны
  | 'waiting-previous'    // предыдущий тейк ещё не готов
  | 'invalid-prompt';     // текст не проходит контракт H3-инспектора

export type PrepItem = {
  shotKey: string;
  state: PrepItemState;
  reason?: string;
  digest?: string;
  jobKey?: string;
};

export function storyboardJobDigest(parts: Record<string, unknown>): string {
  const canonical = canonicalJson(parts);
  return createHash('sha256').update(canonical).digest('hex');
}

export function storyboardPromptBasisReady(shot: PrepShotInput): boolean {
  const sections = shot.sections;
  if (!sections || typeof sections !== 'object') return false;
  const filled = ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music']
    .every((key) => typeof sections[key] === 'string' && (sections[key] as string).trim().length > 0);
  if (!filled) return false;
  const promptBasis = typeof shot.promptBasis === 'string' ? shot.promptBasis.trim() : '';
  const boardBasis = typeof shot.boardBasis === 'string' ? shot.boardBasis.trim() : '';
  return promptBasis.length > 0 && promptBasis === boardBasis;
}

export function storyboardJobKeyFor(shot: PrepShotInput, boardId: string, projectId: string, sceneTitle: string): string {
  return storyboardJobDigest({
    boardId, projectId, sceneTitle, shotKey: shot.shotKey,
    basis: (shot.promptBasis ?? '').trim(),
    sections: shot.sections ?? null,
    references: shot.referenceAssetIds,
    // Каноническая сериализация включает вложенные поля целиком, поэтому
    // previousTake остаётся объектом: смена runId или assetVersionId
    // меняет digest.
    previousTake: shot.previousTake ? { runId: shot.previousTake.runId, assetVersionId: shot.previousTake.assetVersionId } : null,
    canvas: [shot.width, shot.height],
    durationSeconds: shot.durationSeconds,
    seed: STORYBOARD_PREP_SEED,
  });
}

/**
 * PLAN серии: по порядку планов доски. dependencyReady(shotKey) — готов ли
 * текущий тейк предыдущего плана (для previous_shot). links — текущие
 * directorLinks доски. jobState(jobId) — статус задачи Director (неизвестно →
 * undefined; неизвестный статус НЕ блокирует повтор: ссылка с тем же digest
 * просто сохраняется).
 */
export function planStoryboardSeries(
  shots: PrepShotInput[],
  boardId: string,
  projectId: string,
  sceneTitle: string,
  links: Record<string, PrepLink | undefined>,
  dependencyReady: (shotKey: string) => boolean,
  jobState?: (jobId: string) => string | undefined,
): PrepItem[] {
  const items: PrepItem[] = [];
  for (let index = 0; index < shots.length; index += 1) {
    const shot = shots[index];
    const digest = storyboardJobKeyFor(shot, boardId, projectId, sceneTitle);
    const jobKey = `sb:${digest}`;
    if (!storyboardPromptBasisReady(shot)) {
      items.push({ shotKey: shot.shotKey, state: 'not-ready', reason: 'Промпт не записан или устарел (basis не совпадает с доской).', digest });
      continue;
    }
    const refs = shot.referenceAssetIds ?? [];
    if (!shot.referencesOnBoard || refs.length < 1 || refs.length > 9 || new Set(refs).size !== refs.length) {
      items.push({ shotKey: shot.shotKey, state: 'invalid-references', reason: 'Нужны 1..9 существующих референсов без дублей.', digest });
      continue;
    }
    let promptText = '';
    try {
      promptText = composeStoryboardH3Prompt(shot.sections as Record<string, string>);
      validateStoryboardReferencePlan(refs.length, promptText);
    } catch (error) {
      items.push({ shotKey: shot.shotKey, state: 'invalid-references', reason: (error as Error).message, digest });
      continue;
    }
    if (shot.continuationMode === 'previous_shot') {
      const previous = index > 0 ? shots[index - 1] : null;
      if (!previous || !dependencyReady(previous.shotKey)) {
        items.push({ shotKey: shot.shotKey, state: 'waiting-previous', reason: 'Предыдущий план ещё без готового тейка: серия честно ждёт, повторите подготовку после его рендера.', digest });
        continue;
      }
    }
    // Предревалидация тем же H3-инспектором, что и создание задачи
    // (apps/api/src/pg-jobs.ts): многошотовый текст без таймкодов
    // «At MM:SS.mmm,» отклоняется честно и ДО мутаций каталога/очереди.
    // frameCount совпадает с длиной графа исполнителя (storyboardH3Length
    // детерминирована); при недопустимой длительности проверка пропускается
    // — её честно выполнит исполнитель при построении графа.
    let frameCount = 0;
    try { frameCount = storyboardH3Length(shot.durationSeconds); } catch { frameCount = 0; }
    if (frameCount > 0) {
      const findings = inspectH3Prompt(promptText, {
        mode: 'ref2va',
        frameCount,
        referenceCounts: { image: refs.length, video: shot.continuationMode === 'previous_shot' ? 1 : 0, audio: 0 },
      });
      const errors = findings.filter((finding) => finding.severity === 'error');
      if (errors.length) {
        items.push({ shotKey: shot.shotKey, state: 'invalid-prompt', reason: `Текст не проходит контракт H3-промпта (${errors.map((finding) => finding.code).join(', ')}). ${errors[0].message}`, digest });
        continue;
      }
    }
    const link = links[shot.shotKey];
    if (link?.jobId) {
      if (link.digest === digest) {
        const state = jobState?.(link.jobId);
        items.push({ shotKey: shot.shotKey, state: 'skip-existing', reason: state ? `Задача уже есть (${state}); повтор не дублирует.` : 'Задача уже есть; статус будет показан по /v1/jobs.', digest, jobKey });
        continue;
      }
      // digest изменился (правка промпта/ссылок/ревизии): старую задачу НЕ
      // переиспользуем, создаём новую версию; ссылка обновится исполнителем.
    }
    items.push({ shotKey: shot.shotKey, state: 'create-job', digest, jobKey });
  }
  return items;
}
