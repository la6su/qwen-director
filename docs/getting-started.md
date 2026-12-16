# Быстрый старт

## Требования

- Node.js и npm. Реально проверено на macOS (Node.js 26.13.1,
  npm 11.20): `npm ci`, `npm run typecheck`, `npm run build:web`.
- Опционально (установки — только по желанию, под выбранный режим):
  - Docker — локальная PostgreSQL для сценария `QWEN_STORAGE=postgres`;
  - локальный ComfyUI — реальная генерация через графы workflow;
  - venv Python 3.10+ — только для моста Storyboard Agent;
  - `ffmpeg`/`ffprobe` в PATH на хосте API — экспорт аниматика в MP4
    через реальный API (в демо его нет; GPU и модели не нужны).

## UI демо (без БД, GPU и моделей)

Самый быстрый путь — синтетический read-only режим для изучения и
разработки UI: 0 моделей, 0 GPU, без Docker, Python, ComfyUI, ключей и
аккаунтов.

```sh
npm ci
npm run demo
```

Прямая ссылка на Аниматик:
`http://127.0.0.1:5174/?project=demo-car-scene&view=animatic`
(корень `http://127.0.0.1:5174` — студия).

Порт переопределяется для QA: `QWEN_DEMO_PORT=<порт> npm run demo`.
Остановка — Ctrl+C. Все запросы демо-сервера строго локальны; мутации и
неизвестные маршруты отвечают `DEMO_READ_ONLY`. Демо — отдельный
синтетический сервер, а не API и не память БД. Smoke-контракт —
`npm run smoke:dev-demo`. Режимы глубже (API+PostgreSQL, ffmpeg,
Storyboard Agent, рендер) — [docs/minimum-setup.md](minimum-setup.md).

## Установка

```sh
npm ci
```

Внимание: `.env` автоматически не подхватывается — переменные
(`DATABASE_URL`, `QWEN_STORAGE` и другие) экспортируйте в терминале
перед запуском. `npm run dev:api` по умолчанию включает
`QWEN_STORAGE=postgres`.

## Запуск разработки

```sh
npm run dev:api    # API: http://127.0.0.1:4310 (QWEN_API_HOST/QWEN_API_PORT)
npm run dev:web    # UI Vite: http://127.0.0.1:5173, прокси /v1 -> API
```

Worker (локальный исполнитель):

```sh
npm --workspace apps/worker run start
```

Локальный production-сервер UI (собирает `apps/web/dist`, только
loopback, требует `QWEN_API_TOKEN`):

```sh
npm run build:web
node scripts/director_web_local.mjs   # по умолчанию http://127.0.0.1:14173
```

## PostgreSQL (опционально)

Одноразовый запуск dev-БД (Docker) и API — в одной вкладке терминала
(macOS); полный разбор режимов — [docs/minimum-setup.md](minimum-setup.md):

```sh
export POSTGRES_USER=qwendirector POSTGRES_DB=qwendirector POSTGRES_PORT=54329
# Для ПЕРВОГО запуска — одноразовый пароль; сохраните его локально
# для повторных запусков; существующую БД не меняйте.
export POSTGRES_PASSWORD="$(openssl rand -hex 18)"
docker compose -f docker-compose.dev.yml --profile dev up -d --wait postgres
export DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/${POSTGRES_DB}" QWEN_STORAGE=postgres
npm run db:migrate
npm run dev:api
```

Во второй вкладке: `npm run dev:web`. `POSTGRES_PASSWORD` — пароль БД;
он не путается с `QWEN_API_TOKEN` (Bearer-токен API).

## Порты по умолчанию

| Сервис              | Порт        | Переменная                  |
|---------------------|-------------|-----------------------------|
| UI демо (Vite+mock) | 5174        | `QWEN_DEMO_PORT`            |
| API                 | 4310        | `QWEN_API_PORT`             |
| UI (Vite dev)       | 5173        | —                           |
| UI (локальный prod) | 14173       | `QWEN_WEB_PORT`             |
| ComfyUI             | 8188        | `COMFYUI_URL`               |
| llama.cpp           | 8081        | `QWEN_LLAMA_URL`            |
| PostgreSQL (dev)    | 54329       | `POSTGRES_PORT`             |

## Переменные

Полный список с комментариями — [.env.example](../.env.example).
Секреты задавайте локально; в репозиторий они не коммитятся.
Минимальные требования и разбор режимов —
[docs/minimum-setup.md](minimum-setup.md).
