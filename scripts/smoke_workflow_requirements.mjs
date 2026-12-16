#!/usr/bin/env node
/**
 * smoke_workflow_requirements.mjs — smoke для scripts/workflow_requirements.mjs.
 *
 * Проверяет на РЕАЛЬНЫХ графах репозитория: точные файлы и каталоги моделей,
 * маппинг расширений, честное поведение на ошибках и --json.
 * Сеть, скачивания и GPU не используются.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const script = resolve(scriptDir, 'workflow_requirements.mjs');

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`  [${ok ? 'ok' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
}

function run(args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: 'utf8', ...options });
}

function jsonRun(graphPath) {
  const proc = run([graphPath, '--json']);
  if (proc.status !== 0) throw new Error(`--json упал (код ${proc.status}): ${proc.stderr || proc.stdout}`);
  return JSON.parse(proc.stdout);
}

// 1. Solar H3 Steppe: точный перечень файлов.
{
  const result = jsonRun('workflows/solar_blocking_h3_steppe.api.json');
  const expected = [
    ['unet', 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors'],
    ['loras', 'solarrenderer_control_lora.safetensors'],
    ['loras', 'pika_h3_flex_ref2va_v1_bf16.safetensors'],
    ['clip', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'],
    ['vae', 'minimax_h3_video_vae_fp16.safetensors'],
    ['latent_upscale_models', 'steppe_h3_video_259M_4step.safetensors'],
  ];
  const actual = result.modelFiles.map((item) => [item.dir, item.file]).sort();
  const expectedSorted = expected.map(([dir, file]) => [dir, file]).sort();
  record('solar: 6 файлов в правильных каталогах', JSON.stringify(actual) === JSON.stringify(expectedSorted), actual.join(' | '));
  const hints = result.extensionHints.map((hint) => hint.extension);
  record('solar: расширения SolarRenderer и ComfyUI-Steppe распознаны', hints.some((h) => h.includes('SolarRenderer')) && hints.some((h) => h.includes('ComfyUI-Steppe')), hints.join(' | '));
  record('solar: входы LoadVideo/LoadImage перечислены', result.inputFileEntries.some((item) => item.class === 'LoadVideo') && result.inputFileEntries.some((item) => item.class === 'LoadImage'));
}

// 2. Qwen Image 2.1 T2I: три файла.
{
  const result = jsonRun('workflows/qwen_image_2.1_text_to_image.api.json');
  const actual = result.modelFiles.map((item) => `${item.dir}/${item.file}`).sort();
  const expected = [
    'unet/qwen_image_2.1_int8_convrot.safetensors',
    'clip/qwen3vl_8b_int8_convrot.safetensors',
    'vae/qwen_image_2.1_vae_bf16.safetensors',
  ].sort();
  record('qwen t2i: 3 файла', JSON.stringify(actual) === JSON.stringify(expected), actual.join(' | '));
}

// 3. Pika Flex (шестичастный профиль): RefMod не считается файлом весов.
{
  const result = jsonRun('workflows/h3_pika_flex_refmod_lr_s04_listen_v1.api.json');
  const dirs = result.modelFiles.map((item) => item.dir);
  record('pika: unet+clip+2×vae+loras', dirs.filter((d) => d === 'vae').length === 2 && dirs.includes('unet') && dirs.includes('clip') && dirs.includes('loras'), dirs.join(','));
  record('pika: MiniMaxH3RefModsLoader — немаппенный (не файл весов)', result.unmappedLoaders.includes('MiniMaxH3RefModsLoader') && !result.modelFiles.some((item) => item.file.includes('qd_')));
  record('pika: ноды MiniMax H3 помечены «сверьте»', result.extensionHints.some((hint) => hint.nodes.some((node) => node.startsWith('MiniMaxH3'))));
}

// 4. Ошибки: нет аргумента, нет файла, битый JSON, граф без моделей.
{
  const proc = run([]);
  record('без аргумента → exit 2 + usage', proc.status === 2 && /Usage/.test(proc.stderr));
}
{
  const proc = run(['workflows/нет-такого-файла.api.json']);
  record('нет файла → exit 2 GRAPH_NOT_FOUND', proc.status === 2 && /GRAPH_NOT_FOUND/.test(proc.stderr));
}
{
  const dir = mkdtempSync(join(tmpdir(), 'qd-wf-req-'));
  const badJson = join(dir, 'bad.api.json');
  writeFileSync(badJson, '{сломанный', 'utf8');
  const proc = run([badJson]);
  record('битый JSON → exit 2 GRAPH_INVALID_JSON', proc.status === 2 && /GRAPH_INVALID_JSON/.test(proc.stderr));
  const emptyGraph = join(dir, 'empty.api.json');
  writeFileSync(emptyGraph, JSON.stringify({ '1': { class_type: 'PrimitiveFloat', inputs: { value: 1 } } }), 'utf8');
  const emptyProc = run([emptyGraph, '--json']);
  const emptyResult = emptyProc.status === 0 ? JSON.parse(emptyProc.stdout) : null;
  record('граф без моделей → exit 0, modelFiles пуст', emptyProc.status === 0 && emptyResult?.modelFiles?.length === 0);
  const humanProc = run([emptyGraph]);
  record('граф без моделей → понятный текст', humanProc.status === 0 && /не найдены/i.test(humanProc.stdout));
}

// 5. Читаемость человекочитаемого вывода.
{
  const proc = run(['workflows/solar_blocking_h3_steppe.api.json']);
  record('человекочитаемый вывод содержит пути models/<папка>', proc.status === 0 && proc.stdout.includes('models/latent_upscale_models/steppe_h3_video_259M_4step.safetensors'));
  record('предупреждение о сторонних лицензиях присутствует', /скрипт только читает локальный граф/i.test(proc.stdout));
}

const failed = results.filter((item) => !item.ok);
console.log('');
console.log(`SMOKE workflow_requirements: ${results.length - failed.length}/${results.length} проверок пройдено.`);
if (failed.length) {
  console.error('SMOKE workflow_requirements: FAIL');
  process.exit(1);
}
console.log('SMOKE workflow_requirements: OK');
process.exit(0);