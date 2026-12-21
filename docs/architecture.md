# Архитектура

npm workspaces-монорепозиторий; TypeScript везде, рантайм — Node.js.
Python используется только как тонкий мост (Storyboard Agent).

## Приложения

- `apps/api` (Fastify): каталог проектов/сцен/шотов, утверждения
  (approvals), transactional-очередь, планировщик, admin-gate
  (роли/ACL, отдельное подключение оператора), маршруты моста раскадровки
  (`/v1/storyboard/*`), подготовка планов/серии раскадровки в очередь
  Director (`.../prepare`) и импорт готовых тейков (`.../import-take`),
  экспорт аниматика.
- `apps/worker`: исходящее соединение с API; регистрация узла,
  heartbeat, capability-aware claim, durable attempts с lease/fencing,
  исполнение через адаптеры; результат — в CAS. Worker не пишет в БД
  напрямую.
- `apps/web` (Vue 3 + Vite): UI проектов, шотов, очереди, workbench
  генерации, редактор аниматика, импорт графов workflow.

## Пакеты

- `packages/domain` — сущности и переходы состояний задачи.
- `packages/contracts` — версионированные DTO и схемы валидации.
- `packages/workflow-adapters` — mock-исполнитель (по умолчанию),
  ComfyUI-адаптер, H3-профили, Solar-блокинг, Steppe-upscale,
  каталог workbench-графов, контракты графа раскадровки H3 Ref2AV
  (`storyboard-graph` / `storyboard-graph-build`).
- `packages/storage` — локальное content-addressed хранилище (CAS),
  SQL-миграции (001–031).
- `packages/config` — проверка конфигурации.

## Поток задачи

1. Оператор создаёт задачу (шот, промпт, референсы, профиль workflow).
2. Задача проходит ручное утверждение (approval); без него не исполняется.
3. Worker claim-ит задачу (lease, идемпотентность, attempt/fencing).
4. Адаптер исполняет: mock (без сети/GPU) или ComfyUI (локальный
   `/prompt` → polling `/history` → collect).
5. Результат кладётся в CAS с provenance (хэши, lineage, снапшоты входов).
6. Повторная доставка допустима; повторное принятие результата — нет.

## Хранилище и миграции

`QWEN_STORAGE=memory` — без БД (разработка и большинство smoke).
`QWEN_STORAGE=postgres` — PostgreSQL; схема накатывается
`npm run db:migrate` (каталог `packages/storage/migrations`).

## Модель графов

Workflow-графы — JSON в формате ComfyUI API (`workflows/*.api.json`).
Импорт, валидация по `/object_info`, привязка профилей и референсов —
в `packages/workflow-adapters` и UI (WorkflowWizard).

## Раскадровка → очередь Director

Доска раскадровки (`/v1/storyboard/*`, мост `scripts/storyboard_bridge.py`
к внешнему Storyboard Agent) и очередь задач — разные сущности:
утверждение доски не утверждает задачу.

- `POST /v1/storyboard/boards/:boardId/prepare` явно готовит план/серию:
  задачи создаются только в `awaiting_approval` через штатную очередь
  (`/v1/director/jobs`), только для реально готовых планов (актуальный
  `prompt.basis`, 1..9 референсов), повтор идемпотентен по digest;
  автоматического approve и прямых отправок в ComfyUI нет.
- `POST .../shots/:shotKey/import-take` — готовый ролик проекта как
  текущий тейк доски: принимается только `assetVersionId` каталога
  (принадлежность проекту, тип `video/*` и CAS-хеш проверяет сервер),
  размеры/длительность — локальный ffprobe без сети.
- Продолжение `previous_shot` включается только `QWEN_STORYBOARD_MOTION=1`
  в окружении API; без готового текущего тейка предыдущего плана серия
  честно ждёт (`waiting-previous`). Проводка хвоста — через ноды
  MotionContext установленного расширения ComfyUI (см.
  `docs/storyboard-agent.md` и `scripts/storyboard_motion_nodes.py`).
- Граф задачи строится `buildStoryboardH3Ref2AVGraph` под число
  референсов и длительность и проходит штатный H3-контур валидации;
  узкий валидатор цепочки MotionContext не ослабляет общие проверки
  слотов референсов.

## Контракт адаптеров

Жизненный цикл попытки, привязки, lease/fencing, сохранение ID внешнего
запуска до poll при `receiptPersistenceVersion: 1`, неизвестный исход и
сверка описаны в [workflow-adapter-contract.md](workflow-adapter-contract.md).

Паузы приёма и выдачи независимы, каждая не затрагивает ранее выданные
попытки.
