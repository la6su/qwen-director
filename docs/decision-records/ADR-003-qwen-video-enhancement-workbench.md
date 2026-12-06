# ADR-003: постобработка видео запускается отдельным QwenDirector workbench

- Дата: 2026-11-17.
- Статус: принято для локального теста `RH_DLSS5Enhance`.
- Область: workflow-adapters, QD job snapshots, worker input staging и CAS provenance.

## Контекст

Повторный полный H3 + 3D latent-refine прогон занимает несколько минут. Для оценки DLSS5 этого не требуется: уже созданный H3 source можно взять как immutable CAS reference и пропустить через отдельный post-process job. Прямой submit в ComfyUI нарушил бы approval, lease/fencing и результатный provenance flow. Обычные workbench-контракты принимают image references, поэтому для этого теста нужен типизированный video input и SaveVideo output.

## Решение

Добавлен `video-enhance` workbench с одним видео reference. Разрешённая цепочка: `VHS_LoadVideoPath → CreateVideo → RH_DLSS5Enhance → SaveVideo`. API проверяет media type и exact video binding; worker сохраняет reference под attempt-scoped input, разрешает абсолютный путь под `QWEN_COMFY_INPUT_ROOT`, затем выполняет граф через общий Comfy workbench executor. Runtime schema preflight обязателен перед профилем; job создаётся и проходит обычный manual approval, lease/fencing, CAS upload и manifest.

Reference UI workflow остаётся неизменным. Для H3 generation используется отдельный Ref2VA/RefMod latent-refine profile; DLSS5 candidate работает только после source video и имеет собственный profile hash. Статические параметры DLSS5 задаются в immutable graph revision, а source video ID — в immutable job references.

## Результат теста и ограничения

DLSS5 workbench обработал тестовый граф на локальной GPU без OOM. Enhancement остаётся выборочным QC-инструментом, не обязательной массовой стадией. `CreateVideo` собирает кадры и аудио из loader и перекодирует звук; полученный AAC не является master. Финальный результат обязан использовать исходный аудио-трек без подмены.

Контракт не доказывает визуального качества и не выбирает take. Требуется локальная визуальная проверка: сначала проверить входной и выходной frame count, aspect/resolution, temporal seams, цвета, encoded audio и полное время обработки. Не менять GPU/системную конфигурацию и не отправлять материалы наружу.
