# AGENTS.md — контекст для агента (Codex и подобного)

Локальная режиссёрская студия для AI-видео: проекты, шоты, очередь задач с ручным
утверждением, графы workflow (формат ComfyUI API), редактор аниматика.
Local-first: по умолчанию без сети и внешних провайдеров.

## Старт агента — по шагам

1. `git status`/`git diff`: чужие незакоммиченные правки сохраняй; не откатывай, не коммить без запроса.
2. Прочитай `README.md`, `CONTRIBUTING.md`, `docs/status.md`, `docs/minimum-setup.md`.
3. `npm ci` (один раз), затем `npm run typecheck`.
4. `npm run demo` — UI на `http://127.0.0.1:5174`; Аниматик:
   `http://127.0.0.1:5174/?project=demo-car-scene&view=animatic`

## Карта кода и где делать правки

- `apps/api` — Fastify: каталог, утверждения, очередь, admin-gate, мост
  раскадровки (`storyboard-config/bridge/routes.ts`). API-правки → сюда.
- `apps/web` — Vue 3 + Vite: UI студии и аниматик. UI-правки → `apps/web/src`.
- `apps/worker` — исполнитель: claim, durable attempts, адаптеры, CAS.
- `packages/domain` и `packages/contracts` — сущности, переходы, DTO;
  `packages/storage` — CAS-хранилище и SQL-миграции; `packages/config`.
- `packages/workflow-adapters` — исполнители, профили, каталог графов.
- `workflows/` — обезличенные графы ComfyUI API; `scripts/` — smoke и мосты; доки → `docs/`.

## Ключевые файлы (Vue/TS)

- UI: `apps/web/src/App.vue`; аниматик — `components/AnimaticView.vue`, `animatic-scene.ts`
  (сцена/камера), `animatic-draw.ts`, `animatic-draft.ts` (черновики), `animatic-export.ts` (MP4).
- Мастер генерации — `components/WorkflowWizard.vue`; медиа пул — `components/AssetWorkbench.vue`;
  рядом `ResultCompare.vue`, `ImageExecutionSummary.vue`, `PlannerAssist.vue`.
- Адаптеры: `packages/workflow-adapters/src/executors.ts` (mock и ComfyUI),
  `workbench-catalog.ts`, `h3-profile.ts`, `solar-blocking.ts`, `steppe-upscale.ts`.
- Публичные графы: `workflows/solar_blocking_h3_steppe.api.json`, `qwen_image_2.1_text_to_image.api.json`,
  `qwen_image_21_layout.api.json`, `h3_refmod_create.api.json` + примеры для smoke; состав весов —
  `npm run models -- workflows/<граф>`.

## БД и миграции

- `packages/storage/migrations/` (001–030): `npm run check:migrations`, применение — `npm run db:migrate`;
  `.env` сам не подхватывается.
- PostgreSQL-тесты — только отдельная пустая `_test`-БД (`QWEN_TEST_DATABASE_URL`); чужую БД не трогать.

## Storyboard — честный статус

- Готов бэкенд: маршруты `/v1/storyboard/*`, конфигурация из окружения,
  Python-мост `scripts/storyboard_bridge.py` (`docs/storyboard-agent.md`).
- UI-панель раскадровки в работе и не заявлена — не обещай её.
- В демо `/v1/storyboard/status` честно `disabled`; мост требует Python и `QWEN_STORYBOARD_ROOT`.

## Изменение → точечные проверки (без GPU)

Базовые для любого PR: `npm run typecheck`, `npm run build:web`.
Smoke по умолчанию: `QWEN_STORAGE=memory`, mock-исполнитель — без сети, БД и GPU.

| Изменение | Узкие проверки |
| --- | --- |
| UI, вёрстка, мастер | `smoke:dev-demo`, `smoke:workflow-wizard`, `smoke:asset-workbench` |
| Аниматик | `smoke:animatic`; MP4 — `smoke:animatic-export` (нужен ffmpeg) |
| API, каталог | `smoke:api`, `smoke:catalog` |
| worker, утверждения | `smoke:worker-e2e`, `smoke:executors` |
| графы, профили | `smoke:workflow-requirements`, `smoke:solar-blocking`, `smoke:steppe-profiles` |
| мост раскадровки | `smoke:storyboard-bridge`, `smoke:storyboard-bridge-py` |
| миграции | `check:migrations`; PostgreSQL — только `_test`-БД |
| доменный срез | `check:domain` |

## Ограничения и запреты

- GPU, ComfyUI, сеть наружу, установки, скачивание моделей, публикации — только по запросу владельца.
- Не читай и не выводи секреты; `.env`, личные пути и медиа не коммить.
- Не обходи ручное утверждение задач и revision-проверки графов.
- Не запускай массовые гейты (`check:production`, `check:lab`) и тесты с реальной БД без запроса.
- Не коммить артефакты: `node_modules`, `dist`, `.data`, сгенерированное.

## Готовность и handoff

Готово: `typecheck` + профильные smoke зелёные; демо открывается; UI-изменение проверено
в браузере; в diff нет секретов и артефактов. Handoff (кратко): 1) файлы; 2) проверки
и exit-коды, что не проверялось; 3) ограничения; 4) состояние чужих правок.
