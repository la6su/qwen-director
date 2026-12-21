# Тесты

## Локальная проверка без PostgreSQL и моделей

После `npm ci` запустите `npm run check:local`. Нужны `ffmpeg` и `ffprobe`
в PATH и возможность слушать порты на 127.0.0.1. Скрипт проверяет типы,
сборку, демо, аниматик, экспорт MP4, очередь в памяти и графы с заглушками.
Он печатает код выхода каждого шага и возвращает ненулевой код при ошибках.
Эту же команду использует GitHub Actions в `check-local.yml`.

Для ручной проверки интерфейса запустите `npm run demo` и откройте
[аниматик](http://127.0.0.1:5174/?project=demo-car-scene&view=animatic).
Сервер демо поддерживает только чтение. Черновики сохраняются в браузере.

Для проверки очереди отдельно запустите `npm run dev:memory`.
Проверить API можно через [health](http://127.0.0.1:4310/health).
Состояние очереди сбрасывается при остановке, загруженные файлы могут
оставаться в `.data/assets`. Каталог проектов в этом режиме отвечает
`501 PROJECT_STORAGE_UNAVAILABLE`. Для него нужен PostgreSQL.
Оба сервера останавливаются сочетанием Ctrl+C в своих терминалах.

## Без БД и сети (по умолчанию)

```sh
npm run typecheck          # tsc для всех пакетов + apps/web
npm run build:web          # production-сборка UI
npm run check:domain       # инварианты доменного среза (python3)
npm run check:migrations   # консистентность SQL-миграций
npm run smoke:dev-demo              # демо-сервер UI (локальный Vite + mock API)
npm run smoke:workflow-requirements # офлайн-инспектор моделей графа
```

Smoke-тесты по умолчанию работают на `QWEN_STORAGE=memory` и mock-
исполнителе: без сети, БД и GPU. Примеры:

```sh
npm run smoke:executors
npm run smoke:memory-worker-e2e
npm run smoke:animatic
npm run smoke:animatic-export   # требует ffmpeg/ffprobe
npm run smoke:solar-blocking
npm run smoke:steppe-profiles
npm run smoke:storyboard-bridge # требует Python и QWEN_STORYBOARD_ROOT
npm run smoke:qwen-four-references  # входит в check:local, четыре референса
```

`npm run smoke:compare-image-mask` — отдельный smoke диагностики PNG вне
маски, в `check:local` не входит. Требует Python 3 и ImageMagick (`magick`),
создаёт синтетические PNG во временной директории без сети и пользовательских
данных.

Полный список — в `scripts` корневого `package.json`.

## С тестовой PostgreSQL

Отдельная тестовая БД задаётся переменной окружения (не рабочей):

```sh
QWEN_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/DB_TEST \
  npm run smoke:postgres
```

Тогда же настраиваются `QWEN_TEST_ADMIN_DATABASE_URL` (admin-gate),
`QWEN_GATE_PREFLIGHT_DATABASE_URL` (предполётные проверки ролей).

## CI-подобная проверка

`npm run check:production` последовательно запускает миграционный гейт,
typecheck, сборку и ключевые smoke (требует подготовленной тестовой БД
и установленных `ffmpeg`/`ffprobe`).

## Принципы

- Mock-исполнитель — базовый уровень; реальные исполнители (ComfyUI)
  проверяются отдельными сценариями.
- Проверяются сценарии отказов (таймауты, повторная доставка, гонки
  утверждений), а не только успешный запуск.
