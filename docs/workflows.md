# Workflow: H3, Solar, Steppe

Графы workflow — JSON в формате ComfyUI API (`workflows/*.api.json`).
Они обезличены: примеры не содержат частных данных, имён проектов,
адресов и ключей.

## Что в репозитории

- `solar_blocking_h3_steppe.api.json` — стандартный пресет: блокинг-сцена
  (Solar) + генерация H3 + Steppe-upscale; используется UI-мастером и
  smoke-тестами.
- `qwen_image_2.1_text_to_image.api.json`, `qwen_image_21_layout.api.json`
  — графы Qwen Image 2.1 (text-to-image и layout).
- `h3_refmod_create.api.json` — создание reference-модификаций H3.
- `h3_fl2va_pdd8_first_last_candidate.api.json` — H3 first/last-frame
  вариант (профиль/revisions smoke).
- Анонимизированные примеры H3-графов (`h3_i2va_*`, `h3_pika_flex_refmod_*`,
  `h3_fun_controlnet_union_*`, `video_enhance_dlss5_*`,
  `qwen_image21_*`) — на них проверяются профили и преобразования.

Имена моделей (MiniMax H3, Qwen Image 2.1, Wan Steppe и т.п.) — общеизвестные
названия моделей/компонентов, они сохранены.

## Профили и каталог

- `packages/workflow-adapters/src/workbench-catalog.ts` — каталог
  workbench-графов и их ролей.
- `h3-profile.ts` — профили H3 (режимы, ограничения, префлет).
- `steppe-upscale.ts` / `steppe-weights.ts` — преобразование графа
  H3-генерации через Steppe ×2 (видео-ветка, сохранение аудио-ветки).
- `solar-blocking.ts` — блокинг-сцена и её рендер-пресет.

## Импорт своих графов

UI (WorkflowWizard) и `scripts/inspect_comfy_workflow.mjs` /
`scripts/preflight_active_workflows.mjs` позволяют импортировать и
проверять графы. Перед production-генерацией граф проходит schema
префлет по локальному `/object_info` ComfyUI.

## Точный состав графа без скачиваний

```sh
npm run models -- workflows/solar_blocking_h3_steppe.api.json
```

`scripts/workflow_requirements.mjs` читает ТОЛЬКО локальный JSON-граф и
печатает: какие файлы весов нужны и в какой каталог ComfyUI
(`models/<папка>`) их класть, какие классы нод требуют расширений, и
какие файловые входы графа подключить. Скачиваний, сети и GPU скрипт
не выполняет; лицензии весов сторонние — скачивайте вручную из
официальных источников. Минимальный перечень по каждому графу —
[docs/minimum-setup.md](minimum-setup.md).

## Четыре референса Qwen Image 2.1

- [workflows/qwen_image21_four_references.api.json](../workflows/qwen_image21_four_references.api.json) —
  граф image-edit с четырьмя входами. Порядок ролей — базовая сцена,
  форма, материал, свет.
- Имена файлов в графе (`picture-1-base-scene.png` и далее) — заглушки.
  На каждый вход нужен свой отдельный файл, привязка идёт по порядку.
- Первый вход (базовая сцена) подаётся в сэмплер через VAEEncode.
- Промпт берётся из задания, текст в графе — заглушка.
- Состав моделей и файловых входов — `npm run models -- workflows/qwen_image21_four_references.api.json`.
- Структура и порядок проверяются без рендера командой
  `npm run smoke:qwen-four-references` (входит в `check:local`). Smoke
  не доказывает качество генерации.

## H3 refinement и видео-enhance

- H3 latent refinement остаётся частью одной задачи, его узлы и модель
  входят в фиксированный профиль графа (ADR-002).
- `video-enhance` берёт ранее сохранённое видео как неизменяемый
  референс и прогоняет постобработку отдельной задачей (ADR-003).

## Ограничения

- Schema-префлет и mock E2E не доказывают приемку нового графа:
  реальная генерация проверяется отдельным прогоном на вашей машине.
- Графы-примеры — учебные/тестовые; их промпты обезличены.
