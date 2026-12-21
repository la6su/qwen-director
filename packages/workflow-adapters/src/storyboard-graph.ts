/**
 * чистые контракты графа раскадровки H3 Ref2AV (без DOM/сети/узлов).
 *
 * Граф строится ПОД РАСЧЁТ числа референсов и длительности; статический файл
 * workflows/storyboard_pika_steppe.api.json — только образец-демо. Interface
 * изучен по локальным расширениям ComfyUI (MiniMaxH3ReferenceToVideo,
 * MiniMaxH3MotionContext/Trim, GetVideoComponents); код upstream не копируется.
 *
 * Имена моделей зафиксированы по нашим рабочим workflow (solar_blocking v2,
 * pika-six-step пример): diffusion ref2va v2, Pika Flex ref2va 1.0, LCM +
 * ManualSigmas, Steppe ×2 по умолчанию для видео, CreateVideo/SaveVideo 24 fps.
 * length = округление вверх duration_s*24 до сетки 5+17n.
 */

/** Секции точного H3-промпта (порядок значим: парсер проверяет последовательность). */
export const STORYBOARD_PROMPT_SECTIONS = [
  'subject_definitions', 'summary', 'retention_analysis', 'detailed_description',
  'overall_soundscape', 'non_diegetic_music',
] as const;
export type StoryboardPromptSection = typeof STORYBOARD_PROMPT_SECTIONS[number];

/** Сетка длин H3: 5 + 17n кадров при 24 fps. */
export const H3_FPS = 24;
export const H3_LENGTH_BASE = 5;
export const H3_LENGTH_STEP = 17;

/** Округлить вверх duration_s*24 до ближайшего допустимого значения 5+17n. */
export function storyboardH3Length(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('INVALID_STORYBOARD_DURATION');
  const frames = Math.ceil(durationSeconds * H3_FPS);
  if (frames <= H3_LENGTH_BASE) return H3_LENGTH_BASE;
  return H3_LENGTH_BASE + H3_LENGTH_STEP * Math.ceil((frames - H3_LENGTH_BASE) / H3_LENGTH_STEP);
}

export type StoryboardSections = Record<string, string>;

/**
 * Нормализация секций перед отправкой до worker:
 * - маркер «[Shot 1: 0-4 seconds]» приводится к «[Shot 1] (0-4 seconds)»:
 *   инспектор требует «[Shot 1]» в начале detailed_description, тайминг сохраняется;
 * - у маркеров второго шота и далее («[Shot 2: 4-8 seconds]») к таймингу
 *   добавляется таймкод среза «At MM:SS.mmm,» из начальной границы диапазона:
 *   общий H3-инспектор требует его в начале каждого сегмента со второго
 *   шота. Формат тайминга «начало-конец (секунды)» распознаётся строго; при
 *   любом другом формате маркер остаётся как есть и инспектор честно
 *   отклоняет такой текст (предревалидация в планировщике подготовки).
 * - общие секции не дублируются: функция не добавляет служебных строк сверху.
 */
export function normalizeStoryboardShotMarker(text: string): string {
  return text.replace(/\[Shot\s+(\d+)\s*:\s*([^\]]+)\]/gi, (match, shotNumber: string, timing: string) => {
    const trimmed = timing.trim();
    if (Number(shotNumber) < 2) return `[Shot ${shotNumber}] (${trimmed})`;
    // Сегменты со второго шота инспектор требует начинать с «At MM:SS.mmm,».
    const range = trimmed.match(/^(\d+(?:\.\d+)?)\s*-\s*\d+(?:\.\d+)?\s*s(?:econds?)?$/i);
    if (!range) return `[Shot ${shotNumber}] (${trimmed})`;
    const startSeconds = Number(range[1]);
    if (!Number.isFinite(startSeconds) || startSeconds < 0) return `[Shot ${shotNumber}] (${trimmed})`;
    const minutes = Math.floor(startSeconds / 60);
    const secondsPart = startSeconds - minutes * 60;
    const timecode = `${String(minutes).padStart(2, '0')}:${secondsPart.toFixed(3).padStart(6, '0')}`;
    return `[Shot ${shotNumber}] At ${timecode}, (${trimmed})`;
  });
}

export function normalizeStoryboardSections(sections: StoryboardSections): StoryboardSections {
  const result: StoryboardSections = {};
  for (const key of STORYBOARD_PROMPT_SECTIONS) {
    const value = sections?.[key];
    if (typeof value !== 'string' || !value.trim()) throw new Error('INVALID_STORYBOARD_PROMPT_SECTION');
    result[key] = key === 'detailed_description' ? normalizeStoryboardShotMarker(value) : value;
  }
  return result;
}

/** Точный prompt шести секций в порядке контракта (формат «key:\nзначение»). */
export function composeStoryboardH3Prompt(sections: StoryboardSections): string {
  const normalized = normalizeStoryboardSections(sections);
  return STORYBOARD_PROMPT_SECTIONS.map((key) => `${key}:\n${normalized[key].trim()}`).join('\n\n');
}

/** Проверка ссылок плана: 1..9 референсов, теги <Picture N> не выход за пределы. */
export function validateStoryboardReferencePlan(referenceCount: number, promptText: string): void {
  if (!Number.isInteger(referenceCount) || referenceCount < 1 || referenceCount > 9) throw new Error('INVALID_STORYBOARD_REFERENCE_COUNT');
  const tags = new Set<number>();
  for (const match of promptText.matchAll(/<Picture\s+(\d+)>/g)) tags.add(Number(match[1]));
  for (const tag of tags) if (tag < 1 || tag > referenceCount) throw new Error('STORYBOARD_REFERENCE_TAG_UNBOUND');
  if (/<(?:Audio|Video)\s+\d+>/.test(promptText)) throw new Error('STORYBOARD_UNCONNECTED_MEDIA_TAG');
  for (let tag = 1; tag <= referenceCount; tag += 1) if (!tags.has(tag)) throw new Error('STORYBOARD_REFERENCE_TAG_MISSING');
}

/** Правило серии: зависимый план («previous_shot») ждёт готовый тейк предыдущего. */
export type StoryboardContinuationMode = string | null | undefined;

export function storyboardShotWaitsForPrevious(continuation: StoryboardContinuationMode): boolean {
  return continuation === 'previous_shot';
}

/**
 * Digest плана шота для идемпотентности считается на API-стороне (sha256 от
 * канонического JSON в storyboard-prep.ts): чистый слой не тянет node:crypto.
 */
