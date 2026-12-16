#!/usr/bin/env node
/**
 * workflow_requirements.mjs — `npm run models -- <файл.workflow.api.json>`.
 *
 * Лёгкий офлайн-инспектор: читает ТОЛЬКО локальный JSON-граф workflow
 * (формат ComfyUI API) и печатает Точные файлы моделей и классы нод:
 *
 *   - какие файлы весов нужны и в какой каталог ComfyUI их класть
 *     (models/<папка> — стандартная раскладка ComfyUI);
 *   - какие классы нод требуют расширений (сверка с /object_info);
 *   - какие файловые входы графа (LoadImage/LoadVideo) нужно подключить.
 *
 * Никаких скачиваний, сети, GPU и БД. Лицензии весов — сторонние:
 * скачивайте вручную из официальных источников, этот скрипт ничего
 * не загружает и не предлагает команд для загрузки.
 *
 * Usage:
 *   node scripts/workflow_requirements.mjs workflows/solar_blocking_h3_steppe.api.json
 *   node scripts/workflow_requirements.mjs <файл> --json
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));

/**
 * Известные классы-загрузчики весов → вход, каталог ComfyUI, роль.
 * Только реальные классы графов репозитория; ничего не выдумано.
 */
const MODEL_LOADERS = {
  UNETLoader: { input: 'unet_name', dir: 'unet', role: 'диффузионная модель (UNET)' },
  CLIPLoader: { input: 'clip_name', dir: 'clip', role: 'текстовый энкодер (CLIP)' },
  VAELoader: { input: 'vae_name', dir: 'vae', role: 'VAE' },
  LoraLoader: { input: 'lora_name', dir: 'loras', role: 'LoRA' },
  LoraLoaderModelOnly: { input: 'lora_name', dir: 'loras', role: 'LoRA (только модель)' },
  SolarRendererLoraLoader: { input: 'lora_name', dir: 'loras', role: 'LoRA управления (SolarRenderer)' },
  CheckpointLoaderSimple: { input: 'ckpt_name', dir: 'checkpoints', role: 'checkpoint' },
  ControlNetLoader: { input: 'control_net_name', dir: 'controlnet', role: 'ControlNet' },
  SteppeLoadUpscaler: { input: 'model_name', dir: 'latent_upscale_models', role: 'Steppe-апскейлер латента' },
};

/** Файловые входы (пользовательские материалы, не веса). */
const FILE_INPUT_CLASSES = {
  LoadImage: 'image',
  LoadVideo: 'file',
};

/**
 * Подсказки по расширениям: класс → расширение. Основаны на документации
 * репозитория (docs/solar-blocking.md, docs/next-session.md); для остальных
 * скрипт честно пишет «сверьте с /object_info».
 */
const EXTENSION_HINTS = [
  { pattern: /^SolarRenderer/, extension: 'SolarRenderer (custom_nodes/SolarRenderer)' },
  { pattern: /^Steppe/, extension: 'ComfyUI-Steppe' },
];

function classifyClass(classType) {
  for (const hint of EXTENSION_HINTS) {
    if (hint.pattern.test(classType)) return hint.extension;
  }
  if (/^MiniMaxH3/.test(classType)) return 'ноды MiniMax H3 — сверьте установленное расширение через /object_info вашего ComfyUI';
  return null;
}

function parseArgs(argv) {
  const json = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  return { json, graphPath: positional[0] ?? null };
}

function usage() {
  console.error('Usage: node scripts/workflow_requirements.mjs <файл.workflow.api.json> [--json]');
  console.error('Пример: npm run models -- workflows/solar_blocking_h3_steppe.api.json');
  process.exit(2);
}

function loadGraph(graphPath) {
  let text;
  try {
    text = readFileSync(graphPath, 'utf8');
  } catch {
    console.error(`GRAPH_NOT_FOUND: файл не найден или не читается: ${graphPath}`);
    process.exit(2);
  }
  let graph;
  try {
    graph = JSON.parse(text);
  } catch (error) {
    console.error(`GRAPH_INVALID_JSON: ${graphPath}: ${(error && error.message) ?? error}`);
    process.exit(2);
  }
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    console.error(`GRAPH_INVALID_SHAPE: ${graphPath}: ожидается объект-карта узлов {id: {class_type, inputs}}`);
    process.exit(2);
  }
  return graph;
}

function analyzeGraph(graphPath, graph) {
  const entries = Object.entries(graph).filter(([, node]) => node && typeof node === 'object' && typeof node.class_type === 'string');
  const classes = [...new Set(entries.map(([, node]) => node.class_type))].sort();
  const modelFiles = [];
  const inputFileEntries = [];
  const unmappedLoaders = new Set();

  for (const [nodeId, node] of entries) {
    const classType = node.class_type;
    const inputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};
    const loader = MODEL_LOADERS[classType];
    if (loader) {
      const value = inputs[loader.input];
      if (typeof value === 'string' && value.trim()) {
        modelFiles.push({ node: nodeId, class: classType, file: value.trim(), dir: loader.dir, role: loader.role });
      }
      continue;
    }
    if (classType in FILE_INPUT_CLASSES) {
      const value = inputs[FILE_INPUT_CLASSES[classType]];
      inputFileEntries.push({ node: nodeId, class: classType, file: typeof value === 'string' && value.trim() ? value.trim() : null });
      continue;
    }
    if (/Loader$/.test(classType)) unmappedLoaders.add(classType);
  }

  const extensionMap = new Map();
  const coreClasses = [];
  for (const classType of classes) {
    const extension = classifyClass(classType);
    if (extension) {
      if (!extensionMap.has(extension)) extensionMap.set(extension, []);
      extensionMap.get(extension).push(classType);
    } else {
      coreClasses.push(classType);
    }
  }

  modelFiles.sort((a, b) => `${a.dir}/${a.file}`.localeCompare(`${b.dir}/${b.file}`));

  return {
    graph: graphPath,
    nodeCount: entries.length,
    classes,
    modelFiles,
    inputFileEntries,
    extensionHints: [...extensionMap.entries()].map(([extension, nodes]) => ({ extension, nodes })),
    coreClasses,
    unmappedLoaders: [...unmappedLoaders].sort(),
  };
}

function printHuman(result) {
  console.log(`Граф: ${result.graph}`);
  console.log(`Узлов: ${result.nodeCount}; классов: ${result.classes.length}`);
  console.log('');
  if (result.modelFiles.length) {
    console.log('Модельные файлы (разложите по каталогам ComfyUI models/<папка>):');
    for (const item of result.modelFiles) {
      console.log(`  models/${item.dir}/${item.file}  [узел ${item.node}: ${item.class}; ${item.role}]`);
    }
  } else {
    console.log('Модельные файлы не найдены: в графе нет известных классов-загрузчиков весов.');
  }
  console.log('');
  if (result.inputFileEntries.length) {
    console.log('Файловые входы графа (подключите свои материалы; null — не задан):');
    for (const item of result.inputFileEntries) {
      console.log(`  узел ${item.node}: ${item.class}: ${item.file ?? 'не задан'}`);
    }
    console.log('');
  }
  if (result.extensionHints.length) {
    console.log('Классы, требующие расширений (сверьте с /object_info вашего ComfyUI):');
    for (const hint of result.extensionHints) {
      console.log(`  ${hint.extension}: ${hint.nodes.join(', ')}`);
    }
    console.log('');
  }
  if (result.unmappedLoaders.length) {
    console.log(`Немаппенные классы-загрузчики (значения НЕ считаются файлами весов; проверьте вручную): ${result.unmappedLoaders.join(', ')}`);
    console.log('');
  }
  console.log('Прочие классы нод:');
  console.log(`  ${result.coreClasses.join(', ')}`);
  console.log('');
  console.log('Скрипт только читает локальный граф: скачиваний, сети, GPU и БД не выполняет.');
  console.log('Лицензии весов — сторонние: скачивайте вручную из официальных источников;');
  console.log('выбирайте один workflow и не загружайте всё подряд.');
}

function main() {
  const { json, graphPath } = parseArgs(process.argv.slice(2));
  if (!graphPath) usage();
  const absolute = resolve(process.cwd(), graphPath);
  const graph = loadGraph(absolute);
  const result = analyzeGraph(absolute, graph);
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
  }
}

main();