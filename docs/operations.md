# Эксплуатация и безопасность

## Запуск

- API: `npm run dev:api` (или `QWEN_API_AUTOSTART=true` из корня).
- Worker: `npm --workspace apps/worker run start`.
- UI: `npm run dev:web` (разработка) или `scripts/director_web_local.mjs`
  (локальный production-сервер поверх `apps/web/dist`).

Для узла продакшн-типа используйте свой супервизор (например, systemd);
юниты вашей инфраструктуры в репозиторий не входят.

## Сеть и границы

- API по умолчанию слушает `127.0.0.1:4310`; смените `QWEN_API_HOST`
  только осознанно и защитите токеном.
- `QWEN_API_TOKEN` (если задан) — Bearer-токен на все `/v1/*`;
  `scripts/director_web_local.mjs` без токена не стартует (fail-closed).
- TLS: `QWEN_TLS_CERT_FILE` + `QWEN_TLS_KEY_FILE` задаются вместе.
- Внешние провайдеры и телеметрия выключены:
  `QWEN_EXTERNAL_PROVIDERS_ENABLED=false`, `QWEN_TELEMETRY_ENABLED=false`.
- Мост Storyboard Agent принимает только loopback-URL модели
  (`http://127.0.0.1[:порт][/v1]`).

## Данные

- `.env`, ассеты, дампы и личные данные не коммитятся (см. `.gitignore`).
- CAS-хранилище (`QWEN_ASSET_ROOT`) и кэш worker — локальные каталоги;
  регулярно делайте резервные копии (общая практика: `pg_dump` для БД,
  копирование каталогов CAS).
- `npm run cas:gc-report` — отчёт о состоянии CAS; `--strict` — проверка.

## Admin-gate

Отдельная БД `QWEN_GATE_OPERATOR_DATABASE_URL` и роли
(`QWEN_GATE_OWNER_ROLE`, `QWEN_GATE_RUNTIME_ROLE`, `QWEN_GATE_OPERATOR_ROLE`).
Без явной конфигурации gate-маршруты закрываются (fail-closed).

## Секреты

- Ключи задавайте через переменные окружения (для моста — через имя
  переменной, `QWEN_STORYBOARD_API_KEY_ENV`).
- Значения секретов не логируются и не возвращаются в ответах API.
