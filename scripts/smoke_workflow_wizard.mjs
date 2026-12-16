import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Проверка актуального поведения мастера workflow (старая проверка подписи
// «Проверить и активировать» устарела: активация вынесена в каталог
// кандидатов и выполняется отдельным preflight-запросом).
const wizard = await readFile('apps/web/src/components/WorkflowWizard.vue', 'utf8');
const app = await readFile('apps/web/src/App.vue', 'utf8');
const overlay = await readFile('apps/web/src/components/SolarBlockingReferenceOverlay.vue', 'utf8');

// 1. H3-граница остаётся в мастере.
for (const token of ['MiniMaxH3ReferenceToVideo', 'RandomNoise', 'SaveVideo']) {
  assert.match(wizard, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
}

// 2. Встроенный пресет SolarRenderer без ручного JSON.
for (const token of [
  'solar-blocking',
  'Blender → SolarRenderer H3 · Steppe ×2',
  'solar_blocking_h3_steppe.api.json',
  'LoadVideo',
  'LoadImage',
  'LTXVSeparateAVLatent',
  'SteppeLoadUpscaler',
]) {
  assert.match(wizard, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `мастер: ${token}`);
}

// 3. Явный выбор Steppe ×2 (по умолчанию выключен) и показ места изменения размера.
assert.match(wizard, /Steppe ×2 — явное увеличение вдвое \(по умолчанию выключено\)/);
assert.match(wizard, /detectSteppeUpscale/);
assert.match(wizard, /applySteppeUpscaleToGraph/);
assert.match(wizard, /Размер меняется здесь/);

// 4. Привязки solar-пути: один LoadVideo, один LoadImage, SaveVideo → video.
assert.match(wizard, /solarValid/);
assert.match(wizard, /outputBindings\.value\[id\] === 'video'/);

// 4b. Solar-шаг 2: короткий человеческий заголовок, компактные read-only
// привязки с реальными ID, ясный блок Steppe ×2; без редактируемых ID-полей,
// дублирующей сводки и «отклоняется» на успешном пути (двойной Steppe выключен).
assert.match(wizard, /Блокинг в Blender/);
assert.match(wizard, /solar-binding-row/);
assert.match(wizard, /Стартовый кадр/);
assert.match(wizard, /Результат/);
assert.match(wizard, /Steppe ×2 · 1280×2304 · 24 кадр\/с · без звука/);
assert.match(wizard, /steppeDetection && kind !== 'solar-blocking'/, 'выбор Steppe скрыт на solar-пути');
assert.match(wizard, /image-edit' && kind !== 'solar-blocking'">Image node IDs/, 'поле Image node IDs исключает solar');
assert.doesNotMatch(wizard, /Solar blocking · видео/, 'старая дублирующая сводка удалена');
assert.doesNotMatch(wizard, /Видео блокинга: единственный LoadVideo/, 'старая подсказка Video node IDs удалена');

// 5. Страница приложения: выбор из Media Pool, роли, фиксированные размеры, оверлей.
for (const token of [
  'solarActive',
  'solarVideoAssetId',
  'solarImageAssetId',
  'SolarBlockingReferenceOverlay',
  'first-frame',
  'compileSolarBlockingPrompt',
]) {
  assert.match(app, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `App.vue: ${token}`);
}
assert.match(app, /solarJobParameters\(\)/);

// 5a. Имена ассетов: provenance.logicalName и прочие известные имена, резерв
// по MIME с безопасным расширением; до выбора файлов промпт не компилируется.
assert.match(app, /solarAssetFilename\(asset, 'solar-blocking-video'\)/);
assert.match(app, /solarAssetFilename\(asset, 'solar-first-frame'\)/);
assert.match(app, /if \(!solarReady\.value\) return \{ findings: \[\], warnings \}/, 'гард промпта до выбора файлов');
assert.doesNotMatch(app, /solarReady\.value \? solarJobReferences/, 'промпт не компилируется с пустым набором references');

// 5b. Фиксированные размеры пути заданы в веб-контракте solar-blocking.
const solarWeb = await readFile('apps/web/src/solar-blocking.ts', 'utf8');
for (const token of ['1280', '2304', '640', '1152', '158']) {
  assert.match(solarWeb, new RegExp(token), `solar-blocking.ts: ${token}`);
}
// 5c. Имена/filename: сначала известные имена (в т.ч. provenance), затем
// MIME-резерв; UUID не используется.
for (const token of ['provenance?.logicalName', 'solarAssetFilename', 'solarAssetExtension', "'.mp4'", "'.png'", "'.bin'"]) {
  assert.match(solarWeb, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `solar-blocking.ts: ${token}`);
}
assert.doesNotMatch(solarWeb, /logicalName \?\? videoAsset\.id|logicalName \?\? imageAsset\.id/, 'filename больше не падает в UUID');

// 6. Оверлей: существующие media URL, muted/playsinline/preload, без автоплея, ползунок.
for (const token of ['/v1/assets/', 'muted', 'playsinline', 'preload="metadata"', 'Прозрачность верхнего слоя']) {
  assert.match(overlay, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `оверлей: ${token}`);
}
assert.doesNotMatch(overlay, /autoplay/);

// 7. Старая подпись больше не является частью контракта мастера.
assert.doesNotMatch(wizard, /Проверить и активировать/);

console.log('OK: workflow wizard + solar preset + Steppe ×2 UI contract');