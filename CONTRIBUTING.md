# CONTRIBUTING — участие в разработке

Документ для внешнего разработчика: работа через fork, без доступа к
чужим БД, адресам, токенам и GPU. Всё нужное для первого вклада — здесь.
Для агента (Codex) контекст и команды — в [AGENTS.md](AGENTS.md).

## Чистый Mac: от clone до демо

Требования: git и Node.js/npm. Проверено на macOS (Node.js 26.13.1,
npm 11.20): `npm ci`, `npm run typecheck`, `npm run build:web`.
Для демо не нужны модели, GPU, Docker, Python, ComfyUI, ключи и аккаунты.

```sh
git clone <ваш-fork> qwendirector
cd qwendirector
git checkout -b feat/my-change
npm ci
npm run demo
```

Открой в браузере `http://127.0.0.1:5174/?project=demo-car-scene&view=animatic`
(корень `http://127.0.0.1:5174` — студия; ссылку печатает консоль).
Остановка — Ctrl+C. Порт переопределяется: `QWEN_DEMO_PORT=5175 npm run demo`.

## Как понять, что всё завелось

- В консоли — адрес сервера и прямая ссылка на Аниматик.
- В браузере: нейтральная демо-сцена и три шота с превью-кадрами;
  небольшая маркировка «Демо».
- Демо — синтетический read-only каталог: любой GET работает, мутации
  и неизвестные маршруты честно отвечают `DEMO_READ_ONLY`. Это норма.
- `/ready` честно отвечает `not_ready`: генерационного пути в демо нет.

## Карта редактора

- Аниматик: `apps/web/src/components/AnimaticView.vue`; сцена и камера —
  `animatic-scene.ts`, отрисовка — `animatic-draw.ts`, черновики —
  `animatic-draft.ts` (localStorage), экспорт MP4 — `animatic-export.ts`.
- Студия: `apps/web/src/App.vue` (каталог, шоты, очередь задач);
  мастер генерации — `components/WorkflowWizard.vue`; медиа пул —
  `components/AssetWorkbench.vue`.
- API — `apps/api/src` (каталог, утверждения, очередь, мост раскадровки);
  исполнитель — `apps/worker/src`; домен и DTO — `packages/domain` и
  `packages/contracts`; адаптеры и графы — `packages/workflow-adapters`;
  миграции — `packages/storage/migrations`.
- Точный состав весов графа без скачиваний:
  `npm run models -- workflows/<граф>.api.json`.

## Пример небольшой реальной доработки

Задача: уточнить подпись статуса шота в редакторе аниматика.
Где менять: `apps/web/src/components/AnimaticView.vue` (текст статуса);
при изменении рисунка сцены — `animatic-draw.ts`.
Что проверить: `npm run typecheck`, `npm run smoke:animatic`,
`npm run build:web`; затем глазами в `npm run demo` (ссылка выше).
Такой объём — один PR; держи ветку короткой.

## Пример задания для Codex

> Прочитай `AGENTS.md` и `CONTRIBUTING.md`. Сделай ветку
> `feat/animatic-status-hint`. В редакторе аниматика
> (`apps/web/src/components/AnimaticView.vue`) добавь подсказку рядом
> со статусом шота. Чужие незакоммиченные правки не трогай.
> Прогони `npm run typecheck`, `npm run smoke:animatic`,
> `npm run build:web`. Артефакты не коммить. В отчёте: файлы,
> проверки с exit-кодами, что не проверялось.

## Когда нужны модели и GPU

Только вне демо-режима. Таблица режимов (API + PostgreSQL, ffmpeg,
Storyboard Agent, рендер через отдельную машину) —
[docs/minimum-setup.md](docs/minimum-setup.md); более глубокий запуск —
[docs/getting-started.md](docs/getting-started.md). Для реального API
переменные (`DATABASE_URL`, `QWEN_STORAGE`) задавай в терминале:
`.env` автоматически не подхватывается.

## Диагностика

- Порт занят (`EADDRINUSE`): `lsof -iTCP:5174 -sTCP:LISTEN` и
  `QWEN_DEMO_PORT=<другой> npm run demo`; для API — `QWEN_API_PORT`.
- `npm ci` падает: обнови node/npm до проверенных версий и повтори.
- Пустая страница: открой ссылку с параметрами `?project=...&view=...`
  и посмотри консоль браузера.
- `DEMO_READ_ONLY` на мутации — так и задумано: демо только чтение.
- Демо не пишет в БД и не запускает генерацию; реальный контур —
  [docs/getting-started.md](docs/getting-started.md).

## fork → PR

1. Fork → короткая ветка под одну законченную задачу; основная ветка — `main`.
2. Перед push: `npm run typecheck`, `npm run build:web`,
   `npm run smoke:dev-demo`, `npm run smoke:workflow-requirements`
   и профильные тесты из таблицы в [AGENTS.md](AGENTS.md).
3. Проверь diff: нет секретов, `.env`, личных путей, чужих адресов,
   медиа, `node_modules`, `dist`, `.data`.
4. В PR приложи: что изменилось и зачем; как проверить (команды);
   для UI — скриншот или описание поведения; результаты проверок
   и ограничения. Сырые логи, дампы БД и приватные конфигурации — не нужны.
5. Локальные файлы и секреты остаются на твоей машине.

## Правила кода

- TypeScript: Vue 3/Vite для UI, Node.js/Fastify для API; Python —
  только тонкий адаптер. Документация на русском, идентификаторы —
  на английском.
- Local-first: без облачных вызовов, телеметрии и внешних провайдеров
  по умолчанию; API слушает только loopback.
- Дайте отказам равные тесты: таймауты, повторная доставка, гонки
  утверждений — не только успешный путь.
- Существенные изменения архитектуры сопровождай обновлением доков.

## Вопросы

Открывай issue с шагами воспроизведения и ожидаемым поведением.
Для уязвимостей безопасности — приватный канал, согласованный с
мейнтейнерами; публичный issue не создавай.
