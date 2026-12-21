/**
 * короткий smoke ЧИСТЫХ контрактов подготовки раскадровки:
 * построение графа H3 Ref2AV, длина 5+17n, нормализация маркеров, инъекция,
 * проводка previous_shot (MotionContext/Trim), узкая валидация, планирование
 * серии (stale/идемпотентность/ожидание). Без DOM, сети, БД, GPU и сервисов.
 *
 *   node --import tsx scripts/smoke_storyboard_jobs.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STORYBOARD_PROMPT_SECTIONS, composeStoryboardH3Prompt, normalizeStoryboardShotMarker,
  storyboardH3Length, storyboardShotWaitsForPrevious, validateStoryboardReferencePlan,
} from '../packages/workflow-adapters/src/storyboard-graph.ts';
import { buildStoryboardH3Ref2AVGraph, validateStoryboardMotionContextWiring, STORYBOARD_H3_MODELS, STORYBOARD_H3_SIGMAS } from '../packages/workflow-adapters/src/storyboard-graph-build.ts';
import { createH3WorkflowProfile, injectH3Inputs } from '../packages/workflow-adapters/src/h3-profile.ts';
import { canonicalJson, planStoryboardSeries, storyboardJobKeyFor, storyboardPromptBasisReady } from '../apps/api/src/storyboard-prep.ts';
import { inspectH3Prompt } from '../packages/contracts/src/prompt.ts';
import { validateStoryboardJobPrompt } from '../apps/api/src/pg-jobs.ts';
import { directorJobErrorStatus } from '../apps/api/src/director-job-errors.ts';

let checks = 0;
const check = (label, fn) => { fn(); checks += 1; console.log(`  ok: ${label}`); };

const sections = () => ({
  subject_definitions: '<Picture 1> — герой; <Picture 2> — сцена; <Picture 3> — реквизит. Использовать только по роли.',
  summary: 'Короткое описание кадра.',
  retention_analysis: '<Picture 1> (визуальная ответственность в [Shot 1]): частично сохраняется.',
  detailed_description: '[Shot 1: 0-4 seconds] Медленный наезд, герой идёт к двери.',
  overall_soundscape: 'Атмосфера места и фоли действия.',
  non_diegetic_music: 'N/A',
});
const baseInput = (overrides = {}) => ({
  sections: sections(), width: 960, height: 544, durationSeconds: 4,
  refImageNames: ['sb/ref-1.png', 'sb/ref-2.png'], ...overrides,
});

check('длина H3: округление вверх до сетки 5+17n', () => {
  assert.equal(storyboardH3Length(0.2), 5);
  assert.equal(storyboardH3Length(4), 107);      // 96 кадров → 5+17*6
  assert.equal(storyboardH3Length(5), 124);      // 120 → 5+17*7
  assert.equal(storyboardH3Length(10), 243);     // 240 кадров → 5+17*14
  for (const seconds of [1, 2.5, 4, 6, 8.5, 12]) {
    const length = storyboardH3Length(seconds);
    assert.ok(length >= Math.ceil(seconds * 24), `длина ${length} меньше кадров ${seconds * 24}`);
    assert.equal((length - 5) % 17, 0);
  }
  assert.throws(() => storyboardH3Length(0), /INVALID_STORYBOARD_DURATION/);
  assert.throws(() => storyboardH3Length(Number.NaN), /INVALID_STORYBOARD_DURATION/);
});

check('нормализация маркера [Shot 1: 0-4 seconds] → [Shot 1] с сохранением тайминга', () => {
  assert.equal(normalizeStoryboardShotMarker('[Shot 1: 0-4 seconds] текст'), '[Shot 1] (0-4 seconds) текст');
  const prompt = composeStoryboardH3Prompt(sections());
  assert.ok(!prompt.includes('[Shot 1:'), 'маркер с таймингом не должен оставаться');
  assert.ok(prompt.includes('[Shot 1] (0-4 seconds)'));
  // Общие секции не вставляются повторно: ровно по одному заголовку каждой секции.
  for (const key of STORYBOARD_PROMPT_SECTIONS) {
    const matches = prompt.match(new RegExp(`^${key}:$`, 'gm')) ?? [];
    assert.equal(matches.length, 1, `секция ${key} продублирована`);
  }
  assert.ok(!prompt.includes('is supplied for'), 'служебный boilerplate не должен вставляться');
  assert.throws(() => composeStoryboardH3Prompt({ ...sections(), summary: '  ' }), /INVALID_STORYBOARD_PROMPT_SECTION/);
});

check('граф: референсы 1..9, слоты и привязки в том же порядке', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput({ refImageNames: ['a.png', 'b.png', 'c.png'] }));
  assert.equal(built.length, 107);
  assert.deepEqual(built.referenceBindings.imageNodeIds, ['10', '11', '12']);
  for (let index = 0; index < 3; index += 1) {
    const slot = built.graph['20'].inputs[`ref_images.ref_image_${index}`];
    assert.deepEqual(slot, [String(10 + index), 0]);
    assert.equal(built.graph[String(10 + index)].class_type, 'LoadImage');
  }
  // Штатный контур H3 принимает граф (тот же валидатор, что и у Director).
  const profile = createH3WorkflowProfile('sb-test', 'Storyboard test', built.graph, built.referenceBindings);
  assert.equal(profile.boundary.h3NodeId, '20');
  assert.throws(() => buildStoryboardH3Ref2AVGraph(baseInput({ refImageNames: [] })), /INVALID_STORYBOARD_REFERENCE_COUNT/);
  assert.throws(() => buildStoryboardH3Ref2AVGraph(baseInput({ refImageNames: Array.from({ length: 10 }, (_, i) => `r${i}.png`) })), /INVALID_STORYBOARD_REFERENCE_COUNT/);
});

check('модели и сигмы: имена из рабочих workflow, LCM + ManualSigmas', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput());
  assert.equal(built.graph['1'].inputs.unet_name, STORYBOARD_H3_MODELS.diffusion);
  assert.equal(built.graph['1'].inputs.unet_name, 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors');
  assert.equal(built.graph['5'].inputs.lora_name, 'pika_h3_flex_ref2va_v1_bf16.safetensors');
  assert.equal(built.graph['5'].inputs.strength_model, 1.0);
  assert.equal(built.graph['31'].inputs.sampler_name, 'lcm');
  assert.equal(built.graph['32'].inputs.sigmas, STORYBOARD_H3_SIGMAS);
  assert.equal(built.graph['70'].inputs.fps, 24);
  assert.equal(built.graph['70'].inputs.codec, 'none');
});

check('инъекция в граф: prompt/ширина/длина/seed/имена референсов', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput());
  const profile = createH3WorkflowProfile('sb-inject', 'Storyboard inject', built.graph, built.referenceBindings);
  const injected = injectH3Inputs(profile, {
    prompt: 'точный промпт доски', width: 704, height: 480, length: 141, seed: 7,
    images: [{ name: 'uploaded-1.png' }, { name: 'uploaded-2.png' }],
  });
  assert.equal(injected['20'].inputs.prompt, 'точный промпт доски');
  assert.equal(injected['20'].inputs.width, 704);
  assert.equal(injected['20'].inputs.height, 480);
  assert.equal(injected['20'].inputs.length, 141);
  assert.equal(injected['30'].inputs.noise_seed, 7);
  assert.equal(injected['10'].inputs.image, 'uploaded-1.png');
  assert.equal(injected['11'].inputs.image, 'uploaded-2.png');
  assert.throws(() => injectH3Inputs(profile, { prompt: 'x', width: 960, height: 544, length: 107 }), /H3_REFERENCE_COUNT_MISMATCH/);
});

check('Steppe ×2 по умолчанию: разделение AV, видео ×2, аудио нетронуто', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput());
  assert.equal(built.steppe, true);
  assert.equal(built.graph['50'].class_type, 'LTXVSeparateAVLatent');
  assert.deepEqual(built.graph['52'].inputs.latent, ['50', 0]);
  assert.deepEqual(built.graph['60'].inputs.samples, ['52', 0]);
  assert.deepEqual(built.graph['61'].inputs.samples, ['50', 1]);
  const plain = buildStoryboardH3Ref2AVGraph(baseInput({ steppe: false }));
  assert.equal(plain.graph['50'], undefined);
  assert.deepEqual(plain.graph['60'].inputs.samples, ['34', 0]);
  assert.deepEqual(plain.graph['61'].inputs.samples, ['34', 0]);
});

check('previous_shot: LoadVideo+GetVideoComponents → MotionContext → Trim до сборки', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput({
    previousShot: { fileName: 'cont/prev.mp4', width: 960, height: 544, contextLength: 22 },
  }));
  assert.equal(built.motionContext, true);
  assert.equal(built.previousScaled, false);
  assert.equal(built.graph['40'].class_type, 'LoadVideo');
  assert.equal(built.graph['41'].class_type, 'GetVideoComponents');
  assert.equal(built.graph['43'].class_type, 'MiniMaxH3MotionContext');
  assert.equal(built.graph['43'].inputs.hold, 'pinned');
  assert.equal(built.graph['43'].inputs.context_length, '22');
  assert.equal(built.graph['44'].class_type, 'MiniMaxH3MotionContextTrim');
  assert.deepEqual(built.graph['33'].inputs.conditioning, ['43', 0]);
  assert.deepEqual(built.graph['34'].inputs.latent_image, ['20', 1]);
  assert.deepEqual(built.graph['70'].inputs.images, ['44', 0]);
  assert.deepEqual(built.graph['70'].inputs.audio, ['44', 1]);
  // Единственный видео-вход проводки — LoadVideo 40; без previous_shot его нет.
  assert.deepEqual(built.referenceBindings.videoNodeIds, ['40']);
  assert.deepEqual(built.referenceBindings.imageNodeIds, ['10', '11']);
  validateStoryboardMotionContextWiring(built.graph, true, built.steppe);
  const plain = buildStoryboardH3Ref2AVGraph(baseInput());
  assert.equal(plain.referenceBindings.videoNodeIds, undefined, 'обычный граф без видео-привязок');
});

check('previous_shot ×2 (Steppe): хвост до ТОЧНЫХ width,height через ImageScale', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput({
    previousShot: { fileName: 'cont/prev.mp4', width: 1920, height: 1088 },
  }));
  assert.equal(built.previousScaled, true);
  // Не «четверть нужного размера» через суммарные пиксели, а точный холст шота.
  assert.equal(built.graph['42'].class_type, 'ImageScale');
  assert.equal(built.graph['42'].inputs.width, 960);
  assert.equal(built.graph['42'].inputs.height, 544);
  assert.equal(built.graph['42'].inputs.upscale_method, 'lanczos');
  assert.equal(built.graph['42'].inputs.crop, 'disabled');
  assert.deepEqual(built.graph['43'].inputs.context_frames, ['42', 0]);
  assert.deepEqual(built.graph['43'].inputs.context_audio, ['41', 1]);
  validateStoryboardMotionContextWiring(built.graph, true, built.steppe);
});

check('previous_shot: несовместимый размер — явный стоп, не тайный ref', () => {
  assert.throws(() => buildStoryboardH3Ref2AVGraph(baseInput({
    previousShot: { fileName: 'cont/prev.mp4', width: 1280, height: 720 },
  })), /STORYBOARD_PREVIOUS_SIZE_MISMATCH/);
  // Повреждённая проводка детектируется узким валидатором.
  const built = buildStoryboardH3Ref2AVGraph(baseInput({
    previousShot: { fileName: 'cont/prev.mp4', width: 960, height: 544 },
  }));
  built.graph['33'].inputs.conditioning = ['20', 0];
  assert.throws(() => validateStoryboardMotionContextWiring(built.graph, true, true), /STORYBOARD_MOTION_CONTEXT_WIRING/);
  // Без previous_shot граф не должен содержать motion-узлов.
  const plain = buildStoryboardH3Ref2AVGraph(baseInput());
  assert.equal(plain.motionContext, false);
  assert.throws(() => validateStoryboardMotionContextWiring(plain.graph, true, true), /STORYBOARD_MOTION_CONTEXT_WIRING:40/);
});

check('профиль H3: motion-цепочка принимается, испорченная — отклоняется', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput({
    previousShot: { fileName: 'cont/prev.mp4', width: 1920, height: 1088 },
  }));
  // Строго проверенная цепочка: профиль принимает videoNodeIds ['40'] без ref_videos-слотов.
  const profile = createH3WorkflowProfile('sb-motion', 'Storyboard motion', built.graph, built.referenceBindings);
  assert.deepEqual(profile.referenceBindings?.videoNodeIds, ['40']);
  // Испорченная цепочка: узкий случай не применяется, общие проверки слотов отказывают.
  const broken = structuredClone(built.graph);
  broken['33'].inputs.conditioning = ['20', 0];
  assert.throws(() => createH3WorkflowProfile('sb-motion-bad', 'x', broken, built.referenceBindings), /H3_WORKFLOW_VIDEO/);
  // Два LoadVideo — уже не «один LoadVideo 40»: общий путь, отказ.
  const doubled = structuredClone(built.graph);
  doubled['45'] = { class_type: 'LoadVideo', inputs: { file: 'other.mp4' } };
  assert.throws(() => createH3WorkflowProfile('sb-motion-2video', 'x', doubled, built.referenceBindings), /H3_WORKFLOW_VIDEO/);
  // Инъекция: воркер подменяет file у LoadVideo 40 сталенным именем видео.
  const injected = injectH3Inputs(profile, {
    prompt: 'точный промпт доски', width: 960, height: 544, length: 107, seed: 3,
    images: [{ name: 'uploaded-1.png' }, { name: 'uploaded-2.png' }],
    videos: [{ name: 'qd-3-abc123def456-video-previous-take-x.mp4', subfolder: 'qwendirector_refs/attempt-1' }],
  });
  assert.equal(injected['40'].inputs.file, 'qwendirector_refs/attempt-1/qd-3-abc123def456-video-previous-take-x.mp4');
  assert.equal(injected['10'].inputs.image, 'uploaded-1.png');
  // Ровно одно видео: пропуск или лишнее видео — отказ контракта.
  assert.throws(() => injectH3Inputs(profile, { prompt: 'x', width: 960, height: 544, length: 107, images: [{ name: 'a.png' }, { name: 'b.png' }] }), /H3_REFERENCE_COUNT_MISMATCH/);
  assert.throws(() => injectH3Inputs(profile, { prompt: 'x', width: 960, height: 544, length: 107, images: [{ name: 'a.png' }, { name: 'b.png' }], videos: [{ name: 'v.mp4' }, { name: 'v2.mp4' }] }), /H3_REFERENCE_COUNT_MISMATCH/);
});

check('ссылки: теги <Picture N> строго в пределах 1..9', () => {
  const prompt = composeStoryboardH3Prompt(sections());
  validateStoryboardReferencePlan(3, prompt);
  assert.throws(() => validateStoryboardReferencePlan(0, prompt), /INVALID_STORYBOARD_REFERENCE_COUNT/);
  assert.throws(() => validateStoryboardReferencePlan(2, prompt), /STORYBOARD_REFERENCE_TAG_UNBOUND/);
  assert.throws(() => validateStoryboardReferencePlan(3, prompt.replaceAll('<Picture 3>', '')), /STORYBOARD_REFERENCE_TAG_MISSING/);
  assert.throws(() => validateStoryboardReferencePlan(4, prompt), /STORYBOARD_REFERENCE_TAG_MISSING/);
  assert.throws(() => validateStoryboardReferencePlan(3, prompt + ' <Audio 1> лишнее'), /STORYBOARD_UNCONNECTED_MEDIA_TAG/);
  assert.equal(storyboardShotWaitsForPrevious('previous_shot'), true);
  assert.equal(storyboardShotWaitsForPrevious('cut'), false);
});

const prepShot = (overrides = {}) => ({
  shotKey: 'SH001', title: 'План 001', durationSeconds: 4, width: 960, height: 544,
  continuationMode: null, sections: sections(),
  promptBasis: 'b'.repeat(64), boardBasis: 'b'.repeat(64),
  referenceAssetIds: ['a'.repeat(32), 'c'.repeat(32), 'e'.repeat(32)], referencesOnBoard: true, ...overrides,
});

check('digest серии учитывает предыдущий текущий runId и assetVersionId', () => {
  const dependent = prepShot({ shotKey: 'SH002', continuationMode: 'previous_shot' });
  const without = storyboardJobKeyFor(dependent, 'board1', 'proj1', 'Сцена');
  const first = storyboardJobKeyFor({ ...dependent, previousTake: { runId: 'run-a', assetVersionId: 'a'.repeat(32) } }, 'board1', 'proj1', 'Сцена');
  const secondRun = storyboardJobKeyFor({ ...dependent, previousTake: { runId: 'run-b', assetVersionId: 'a'.repeat(32) } }, 'board1', 'proj1', 'Сцена');
  const secondAsset = storyboardJobKeyFor({ ...dependent, previousTake: { runId: 'run-a', assetVersionId: 'b'.repeat(32) } }, 'board1', 'proj1', 'Сцена');
  assert.notEqual(without, first, 'появление предыдущего тейка меняет digest');
  assert.notEqual(first, secondRun, 'смена runId предыдущего тейка — новая версия');
  assert.notEqual(first, secondAsset, 'смена assetVersionId предыдущего тейка — новая версия');
  assert.equal(storyboardJobKeyFor({ ...dependent, previousTake: { runId: 'run-a', assetVersionId: 'a'.repeat(32) } }, 'board1', 'proj1', 'Сцена'), first);
});

check('digest: разные тексты вложенных sections при неизменном basis меняют digest', () => {
  const baseDigest = storyboardJobKeyFor(prepShot(), 'board1', 'proj1', 'Сцена');
  // basis, ссылки, холст, длительность — те же; меняется ТОЛЬКО текст секции.
  // Регрессия канонического JSON: вложенные значения должны входить целиком.
  const editedSummary = prepShot({ sections: { ...sections(), summary: 'Совсем другой текст сцены.' } });
  assert.notEqual(storyboardJobKeyFor(editedSummary, 'board1', 'proj1', 'Сцена'), baseDigest,
    'правка текста вложенной секции при том же basis — новая версия задачи');
  // Чувствительны все шесть секций по отдельности.
  for (const key of STORYBOARD_PROMPT_SECTIONS) {
    const variant = prepShot({ sections: { ...sections(), [key]: `${sections()[key]} (правка)` } });
    assert.notEqual(storyboardJobKeyFor(variant, 'board1', 'proj1', 'Сцена'), baseDigest,
      `правка секции ${key} должна менять digest`);
  }
  // Изменение basis при том же тексте — тоже новая версия.
  const basisChanged = prepShot({ promptBasis: 'c'.repeat(64), boardBasis: 'c'.repeat(64) });
  assert.notEqual(storyboardJobKeyFor(basisChanged, 'board1', 'proj1', 'Сцена'), baseDigest);
  // Стабильность: тот же вход — тот же digest.
  assert.equal(storyboardJobKeyFor(prepShot(), 'board1', 'proj1', 'Сцена'), baseDigest);
});

check('digest: порядок ключей не влияет; вложенные объекты включаются целиком', () => {
  const baseDigest = storyboardJobKeyFor(prepShot(), 'board1', 'proj1', 'Сцена');
  // Секции в обратном порядке вставки: каноническая сериализация сортирует
  // ключи на каждом уровне — порядок ключей не меняет digest.
  const reversed = prepShot({ sections: Object.fromEntries(Object.entries(sections()).reverse()) });
  assert.equal(storyboardJobKeyFor(reversed, 'board1', 'proj1', 'Сцена'), baseDigest,
    'порядок ключей секций не меняет digest');
  // Изменения previousTake: порядок ключей вложенного объекта не важен,
  // а содержимое (runId / assetVersionId / наличие) — важно.
  const dependent = prepShot({ shotKey: 'SH002', continuationMode: 'previous_shot' });
  const withTake = { runId: 'run-a', assetVersionId: 'a'.repeat(32) };
  const digestA = storyboardJobKeyFor({ ...dependent, previousTake: withTake }, 'board1', 'proj1', 'Сцена');
  assert.equal(storyboardJobKeyFor({ ...dependent, previousTake: { assetVersionId: 'a'.repeat(32), runId: 'run-a' } }, 'board1', 'proj1', 'Сцена'), digestA,
    'порядок ключей previousTake не меняет digest');
  assert.notEqual(digestA, storyboardJobKeyFor({ ...dependent, previousTake: { ...withTake, runId: 'run-b' } }, 'board1', 'proj1', 'Сцена'),
    'смена runId предыдущего тейка — новая версия');
  assert.notEqual(digestA, storyboardJobKeyFor({ ...dependent, previousTake: { ...withTake, assetVersionId: 'b'.repeat(32) } }, 'board1', 'proj1', 'Сцена'),
    'смена assetVersionId предыдущего тейка — новая версия');
  assert.notEqual(digestA, storyboardJobKeyFor({ ...dependent, previousTake: null }, 'board1', 'proj1', 'Сцена'),
    'исчезновение предыдущего тейка — новая версия');
  // Прямой уровень canonicalJson: сортировка на каждом уровне + вложенные значения.
  assert.equal(
    canonicalJson({ b: { y: 1, x: [2, { d: 4, c: 3 }] }, a: 1 }),
    canonicalJson({ a: 1, b: { x: [2, { c: 3, d: 4 }], y: 1 } }),
    'порядок ключей не влияет на канонический JSON',
  );
  assert.notEqual(canonicalJson({ x: { y: 1 } }), canonicalJson({ x: { y: 2 } }),
    'изменение вложенного значения меняет канонический JSON');
});

check('P2-4: многошотовый текст проходит общий H3-инспектор после нормализации', () => {
  const multi = sections();
  multi.detailed_description = '[Shot 1: 0-2 seconds] <Picture 1> входит в кадр. [Shot 2: 2-4 seconds] <Picture 2> обходит героя.';
  const prompt = composeStoryboardH3Prompt(multi);
  assert.ok(prompt.includes('[Shot 1] (0-2 seconds)'), 'маркер первого шота нормализован');
  assert.ok(prompt.includes('[Shot 2] At 00:02.000, (2-4 seconds)'), 'второй шот получает таймкод среза');
  const findings = inspectH3Prompt(prompt, { mode: 'ref2va', frameCount: storyboardH3Length(4), referenceCounts: { image: 3, video: 0, audio: 0 } });
  assert.deepEqual(findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code), [],
    'многошотовый текст с распознанным таймингом проходит общий инспектор');
  // Планировщик подготовки: готовый многошотовый план → create-job, не invalid-prompt.
  const items = planStoryboardSeries([prepShot({ sections: multi })], 'board1', 'proj1', 'Сцена', {}, () => true);
  assert.equal(items[0].state, 'create-job');
  // Честная граница: нераспознанный формат тайминга → invalid-prompt ДО мутаций.
  const bad = sections();
  bad.detailed_description = '[Shot 1: 0-2 s] <Picture 1> входит. [Shot 2: где-то потом] <Picture 2> выходит.';
  const badItems = planStoryboardSeries([prepShot({ sections: bad })], 'board1', 'proj1', 'Сцена', {}, () => true);
  assert.equal(badItems[0].state, 'invalid-prompt');
  assert.match(String(badItems[0].reason), /H3_CUT_TIME_MISSING/);
  // Таймкод вне длительности клипа — тоже честный отказ планирования.
  const late = sections();
  late.detailed_description = '[Shot 1: 0-2 s] <Picture 1> входит. [Shot 2: 90-92 s] <Picture 2> выходит.';
  const lateItems = planStoryboardSeries([prepShot({ sections: late })], 'board1', 'proj1', 'Сцена', {}, () => true);
  assert.equal(lateItems[0].state, 'invalid-prompt');
  assert.match(String(lateItems[0].reason), /H3_CUT_TIME_RANGE/);
});

check('подготовка серии: готовность basis и идемпотентный digest', () => {
  const shots = [prepShot()];
  assert.equal(storyboardPromptBasisReady(prepShot()), true);
  assert.equal(storyboardPromptBasisReady(prepShot({ promptBasis: 'c'.repeat(64) })), false);
  assert.equal(storyboardPromptBasisReady(prepShot({ boardBasis: null })), false);
  const first = planStoryboardSeries(shots, 'board1', 'proj1', 'Сцена', {}, () => true);
  assert.equal(first[0].state, 'create-job');
  const digest = storyboardJobKeyFor(prepShot(), 'board1', 'proj1', 'Сцена');
  const second = planStoryboardSeries(shots, 'board1', 'proj1', 'Сцена', { SH001: { jobId: 'job-1', digest } });
  assert.equal(second[0].state, 'skip-existing');
  const edited = planStoryboardSeries([prepShot({ promptBasis: 'd'.repeat(64), boardBasis: 'd'.repeat(64) })], 'board1', 'proj1', 'Сцена', { SH001: { jobId: 'job-1', digest } });
  assert.equal(edited[0].state, 'create-job', 'stale после правки не переиспользуется — новая версия');
  assert.notEqual(edited[0].digest, digest);
});

check('подготовка серии: jobId без digest (ручная привязка) не считается существующей задачей', () => {
  // Опора инвалидации digest при явной смене привязки в POST director-link:
  // ссылка с jobId, но БЕЗ digest (ручная/чужая задача, привязанная
  // поверх авто-созданной) — НЕ прежняя задача prepare; планировщик
  // обязан создать новую, а не вернуть skip-existing.
  const shots = [prepShot()];
  const manual = planStoryboardSeries(shots, 'board1', 'proj1', 'Сцена', { SH001: { jobId: 'job-manual' } }, () => true);
  assert.equal(manual[0].state, 'create-job', 'ручной jobId без digest не переиспользуется');
  // digest, не описывающий план (чужой/битый), тоже не даёт skip-existing.
  const foreign = planStoryboardSeries(shots, 'board1', 'proj1', 'Сцена', { SH001: { jobId: 'job-1', digest: 'f'.repeat(64) } }, () => true);
  assert.equal(foreign[0].state, 'create-job', 'чужой digest не привязан к плану — новая задача');
});

check('подготовка серии: no cut без предыдущего результата честно ждёт', () => {
  const dependent = prepShot({ shotKey: 'SH002', continuationMode: 'previous_shot' });
  const items = planStoryboardSeries([prepShot(), dependent], 'board1', 'proj1', 'Сцена', {}, () => false);
  assert.equal(items[0].state, 'create-job', 'независимый план готовится');
  assert.equal(items[1].state, 'waiting-previous');
  const ready = planStoryboardSeries([prepShot(), dependent], 'board1', 'proj1', 'Сцена', {}, (key) => key === 'SH001');
  assert.equal(ready[1].state, 'create-job');
  const notReady = planStoryboardSeries([prepShot({ sections: null })], 'board1', 'proj1', 'Сцена', {}, () => true);
  assert.equal(notReady[0].state, 'not-ready');
});

check('статический образец: плоский API JSON, явные привязки 10/11, тот же контур H3', () => {
  const graph = JSON.parse(readFileSync(new URL('../workflows/storyboard_pika_steppe.api.json', import.meta.url), 'utf8'));
  // Файл — ровно содержимое graph (плоский API JSON ComfyUI), как остальные образцы.
  assert.equal(graph['10'].class_type, 'LoadImage');
  assert.equal(graph['11'].class_type, 'LoadImage');
  assert.equal(graph.schemaVersion, undefined, 'обёртка schemaVersion/id/graph в файл не возвращается');
  const profile = createH3WorkflowProfile('storyboard-pika-steppe-demo', 'Storyboard H3 Ref2AV + Steppe ×2 (демо)', graph, { imageNodeIds: ['10', '11'] });
  assert.equal(profile.boundary.h3NodeId, '20');
  assert.equal(graph['1'].inputs.unet_name, 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors');
});

const sbJobBody = (overrides = {}) => ({
  storyboard: {
    boardId: 'a'.repeat(32), shotKey: 'SH001', basis: 'b'.repeat(64), revision: 1,
    sections: Object.fromEntries(STORYBOARD_PROMPT_SECTIONS.map((key) => [key, 'текст секции'])),
  },
  length: 107, width: 960, height: 544, ...overrides,
});

check('API: validateStoryboardJobPrompt блокирует missing inputs и битые поля', () => {
  validateStoryboardJobPrompt(sbJobBody()); // валидное тело проходит без броска
  assert.throws(() => validateStoryboardJobPrompt({ length: 107, width: 960, height: 544 }), /INVALID_STORYBOARD_PROMPT/, 'storyboard отсутствует');
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: null })), /INVALID_STORYBOARD_PROMPT/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, boardId: 'A'.repeat(32) } })), /INVALID_STORYBOARD_BOARD/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, boardId: 'a'.repeat(31) } })), /INVALID_STORYBOARD_BOARD/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, shotKey: 'SH1' } })), /INVALID_STORYBOARD_SHOT/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, shotKey: 'XX001' } })), /INVALID_STORYBOARD_SHOT/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, basis: 'c'.repeat(63) } })), /INVALID_STORYBOARD_BASIS/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, sections: null } })), /INVALID_STORYBOARD_PROMPT/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ storyboard: { ...sbJobBody().storyboard, sections: [] } })), /INVALID_STORYBOARD_PROMPT/);
  assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ workflowReferenceBindings: { workbenchKind: 'solar-blocking' } })), /INVALID_STORYBOARD_WORKBENCH/, 'workbenchKind с раскадровкой несовместим');
  for (const length of [undefined, 4, 6, 106, 1.5, Number.NaN]) {
    assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ length })), /INVALID_STORYBOARD_LENGTH/, `длина ${String(length)} вне сетки 5+17n`);
  }
  validateStoryboardJobPrompt(sbJobBody({ length: 5 }));
  validateStoryboardJobPrompt(sbJobBody({ length: 243 }));
  for (const [width, height] of [[961, 544], [960, 545], [31, 544], [960, 31], [4128, 544], [960, 4128], [Number.NaN, 544]]) {
    assert.throws(() => validateStoryboardJobPrompt(sbJobBody({ width, height })), /INVALID_STORYBOARD_CANVAS/, `холст ${width}×${height}`);
  }
});

check('общий валидатор H3 не ослаблен: испорченная цепочка и чужая проводка отклоняются общими правилами', () => {
  const built = buildStoryboardH3Ref2AVGraph(baseInput({ previousShot: { fileName: 'sb/prev.mp4', width: 960, height: 544, contextLength: 22 } }));
  // Валидная цепочка принимается (эталон).
  createH3WorkflowProfile('sb-ok', 'ok', built.graph, built.referenceBindings);
  // Ломаем проводку MotionContext: context_audio уходит не в 41.
  const broken = structuredClone(built.graph);
  broken['43'].inputs.context_audio = ['42', 0];
  assert.throws(() => createH3WorkflowProfile('sb-broken', 'broken', broken, built.referenceBindings), /H3_WORKFLOW/, 'испорченная цепочка не проходит общие слот-проверки');
  // LoadVideo не на узле 40 — это уже не цепочка раскадровки.
  const misplaced = structuredClone(built.graph);
  misplaced['40'] = misplaced['41']; delete misplaced['41'];
  misplaced['41'] = { class_type: 'LoadVideo', inputs: { video: 'sb/prev.mp4' } };
  assert.throws(() => createH3WorkflowProfile('sb-misplaced', 'misplaced', misplaced, { imageNodeIds: built.referenceBindings.imageNodeIds, videoNodeIds: ['41'] }), /H3_WORKFLOW/, 'video-привязка вне цепочки — общие правила');
  // Инъекция видео-референса в LoadVideo 40 штатным injectH3Inputs.
  const injected = injectH3Inputs(createH3WorkflowProfile('sb-inject', 'inject', built.graph, built.referenceBindings), {
    prompt: 'x', width: 960, height: 544, length: built.length, images: baseInput().refImageNames.map((name) => ({ name })), videos: [{ name: 'sb/prev.mp4' }],
  });
  assert.equal(injected['40'].inputs.file, 'sb/prev.mp4');
  assert.throws(() => injectH3Inputs(createH3WorkflowProfile('sb-inject-bad', 'inject', built.graph, built.referenceBindings), {
    prompt: 'x', width: 960, height: 544, length: built.length, images: baseInput().refImageNames.map((name) => ({ name })), videos: [],
  }), /H3_REFERENCE_COUNT_MISMATCH/, 'число видео-референсов сверяется');
});

// ——— Маппер HTTP-статусов ошибок создания задачи Director ———
//
// Прямые тесты чистой функции directorJobErrorStatus (apps/api/src/director-job-errors.ts,
// используется маршрутом POST /v1/director/jobs в apps/api/src/index.ts): коды
// контракта раскадровки дают 400, прежние статусы прежних кодов сохранены.

check('маппер directorJobErrorStatus: коды раскадровки → 400, прежние статусы сохранены', () => {
  // INVALID_STORYBOARD_PROMPT_SECTION (пустая секция точного промпта) и другие
  // коды валидаторов раскадровки раньше проваливались в 500 — теперь 400.
  assert.equal(directorJobErrorStatus('INVALID_STORYBOARD_PROMPT_SECTION'), 400);
  for (const code of [
    'INVALID_STORYBOARD_PROMPT', 'INVALID_STORYBOARD_PROMPT_SECTION', 'INVALID_STORYBOARD_DURATION',
    'INVALID_STORYBOARD_BOARD', 'INVALID_STORYBOARD_SHOT', 'INVALID_STORYBOARD_BASIS',
    'INVALID_STORYBOARD_WORKBENCH', 'INVALID_STORYBOARD_LENGTH', 'INVALID_STORYBOARD_CANVAS',
    'INVALID_STORYBOARD_REFERENCE_COUNT', 'INVALID_STORYBOARD_REFERENCE_NAME',
    'INVALID_STORYBOARD_PREVIOUS_FILE',
    'STORYBOARD_REFERENCE_TAG_MISSING', 'STORYBOARD_REFERENCE_TAG_UNBOUND',
    'STORYBOARD_UNCONNECTED_MEDIA_TAG', 'STORYBOARD_PREVIOUS_SIZE_MISMATCH',
    'STORYBOARD_MOTION_CONTEXT_WIRING', 'STORYBOARD_MOTION_CONTEXT_UNEXPECTED',
  ]) {
    assert.equal(directorJobErrorStatus(code), 400, `${code} должен маппиться в 400`);
  }
  // Прежние статусы без изменений (семантика старого инлайнового маппера маршрута).
  assert.equal(directorJobErrorStatus('JOB_QUOTA_EXCEEDED'), 429);
  assert.equal(directorJobErrorStatus('CATALOG_REFERENCE_NOT_FOUND'), 404);
  assert.equal(directorJobErrorStatus('IDEMPOTENCY_CONFLICT'), 409);
  assert.equal(directorJobErrorStatus('PLANNER_CONTEXT_STALE'), 409);
  for (const code of [
    'EMPTY_DIRECTOR_PROMPT', 'INVALID_WORKFLOW_PLAN', 'PLANNER_CONTEXT_HASH_REQUIRED',
    'PLANNER_CONTEXT_HASH_INVALID', 'INVALID_PLANNER_DECISION_RECEIPT', 'WORKFLOW_PROFILE_NOT_ACTIVE',
    'REFERENCE_ASSET_NOT_FOUND', 'REFERENCE_MIME_MISMATCH', 'INVALID_REFERENCE_PLAN',
    'INVALID_REFERENCE_ROLE', 'INCOMPLETE_CATALOG_REFERENCE', 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED',
    'WORKBENCH_IMAGE_REFERENCES_REQUIRED', 'WORKBENCH_IMAGE_REFERENCE_COUNT_MISMATCH',
    'IMAGE_EDIT_BOUNDARY_INVALID', 'IMAGE_GENERATE_BOUNDARY_INVALID',
    'IMAGE_EDIT_SAMPLER_MUST_USE_REFERENCE_LATENT', 'INVALID_FL2VA_H3_LENGTH', 'INVALID_H3_I2V_LENGTH',
    // Префиксные правила прежнего маппера — реальные коды валидаторов.
    'PLANNER_DECISION_FIELDS_MISMATCH', 'PLANNER_AUDIT_INVALID', 'H3_EVENT_INVALID',
  ]) {
    assert.equal(directorJobErrorStatus(code), 400, `${code} должен маппиться в 400`);
  }
  // Всё неизвестное — как и раньше — 500.
  assert.equal(directorJobErrorStatus('SOMETHING_UNEXPECTED'), 500);
  assert.equal(directorJobErrorStatus(''), 500);
});

console.log(`storyboard jobs smoke: ${checks} проверок пройдено`);
