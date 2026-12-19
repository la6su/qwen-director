# QwenDirector

Локальная режиссёрская студия для планирования и производства AI-видео:
проекты, сцены, шоты, референсы, задачи с ручным утверждением, графы
workflow в формате ComfyUI API, редактор аниматика и интеграция с
внешним агентом раскадровки.

**Статус: beta.** Каркас и рабочий локальный контур существуют; продуктовая
готовность и приёмка production-генераций не заявляются. Подробности —
в [документации о статусе](docs/status.md).

- Проект распространяется по [MIT + NO CLAUDE (MITNC-1.0)](LICENSE).
  Раздел 2 исключает Anthropic и связанных с ней лиц из числа получателей
  лицензии. У сторонних компонентов и весов моделей свои условия использования.
- Local-first: по умолчанию нет внешних провайдеров, телеметрии и облачных
  вызовов; API слушает только loopback.

## Быстрый старт

Минимум: git и Node.js/npm. Реально проверено на macOS (Node.js 26.13.1,
npm 11.20): `npm ci`, `npm run typecheck`, `npm run build:web`. Для
режима UI-демо не нужны модели, GPU, Docker, Python, ComfyUI, ключи и
аккаунты.

```sh
npm ci
npm run demo
```

Прямая ссылка на Аниматик:
`http://127.0.0.1:5174/?project=demo-car-scene&view=animatic`
(корень `http://127.0.0.1:5174` — студия; ссылку печатает консоль).

Демо — синтетический read-only каталог (строго локально: только GET;
мутации и неизвестные маршруты честно отвечают `DEMO_READ_ONLY`); это
отдельный сервер, а не API и не память БД. Порт переопределяется через
`QWEN_DEMO_PORT`. Smoke-контракт — `npm run smoke:dev-demo`.

Полноценная разработка (API + пустая PostgreSQL, ffmpeg для аниматика,
Storyboard Agent, рендер через worker при ComfyUI на отдельной машине) и
минимальный перечень моделей по графам —
[docs/minimum-setup.md](docs/minimum-setup.md).

## Структура

- `apps/api` — Node.js + Fastify: проекты, шоты, утверждения, очередь,
  планировщик, admin-gate, мост раскадровки.
- `apps/web` — Vue 3 + Vite: UI и редактор аниматика.
- `apps/worker` — локальный исполнитель: claim задач, durable attempts,
  адаптеры (mock, ComfyUI), CAS-результаты.
- `packages/domain`, `packages/contracts` — сущности, переходы состояний,
  версионированные DTO.
- `packages/workflow-adapters` — mock/ComfyUI-исполнители, графы H3,
  Solar-блокинг, Steppe-upscale.
- `packages/storage` — content-addressed хранилище и SQL-миграции.
- `workflows/` — обезличенные графы workflow (примеры и стандартные пресеты).
- `scripts/` — smoke-тесты, миграции, локальные адаптеры (в том числе мост
  Storyboard Agent).

## Документация

1. [Минимальная настройка и режимы](docs/minimum-setup.md)
2. [Быстрый старт](docs/getting-started.md)
3. [Архитектура](docs/architecture.md)
4. [Эксплуатация и безопасность](docs/operations.md)
5. [Тесты](docs/testing.md)
6. [Workflow: H3, Solar, Steppe](docs/workflows.md)
7. [Редактор аниматика](docs/animatic.md)
8. [Storyboard Agent (внешняя зависимость)](docs/storyboard-agent.md)
9. [Статус и ограничения](docs/status.md)
10. [Участие в разработке](CONTRIBUTING.md)

## Безопасность и участие

- Не коммитьте `.env`, секреты, личные медиа, адреса и пути вашей
  инфраструктуры.
- API и worker по умолчанию работают на loopback; внешние исполнители
  отключены.
- Storyboard Agent — отдельная внешняя зависимость; в этот репозиторий её
  код не копируется (см. [документацию](docs/storyboard-agent.md)).
- Вклад через fork: ветка → pull request; правила и проверки —
  [CONTRIBUTING.md](CONTRIBUTING.md), режимы и требования —
  [docs/minimum-setup.md](docs/minimum-setup.md).
