# worker

TypeScript worker для локальных исполнителей. Регистрирует node, поддерживает heartbeat и capability-aware claim, выполняет durable attempts через HTTP hooks API и не подключается к БД напрямую.

Поддерживаемые execution paths:

- `llama.cpp` — локальное текстовое выполнение через `QWEN_LLAMA_URL`;
- `comfyui` — загрузка references, инъекция immutable H3 workflow snapshot и polling/collect финального output через `COMFYUI_URL`.

ComfyUI references изолируются в подпапках по attempt ID. По умолчанию worker использует `/upload/image`; если этот endpoint недоступен или падает, а worker и ComfyUI имеют общий файловый доступ, явно заданный `QWEN_COMFY_INPUT_ROOT` переключает staging на локальный input root. Оба пути формируют `qwendirector_refs/<attemptId>` либо `qwendirector_refmods/<attemptId>` и передают ComfyUI только относительное имя входного файла. При локальном staging запрещены path traversal, symlink-компоненты и overwrite существующего файла. После завершения/ошибки worker удаляет только attempt-папки. Без этой настройки используется HTTP upload, файлы сохраняются; очистка при аварийном завершении worker не выполняется, остатки требуют отдельной ручной проверки.

Запуск из checkout:

```sh
npm --workspace apps/worker run start
```

Для постоянного запуска используй пример unit-файла [`deploy/systemd/qwendirector-worker.service.example`](../../deploy/systemd/qwendirector-worker.service.example). Worker не запускает job без ручного approval и не хранит состояние в собственной БД.

См. [архитектуру](../../docs/architecture.md) и [следующую сессию](../../docs/next-session.md).
