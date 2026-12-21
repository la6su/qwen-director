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

## Диагностика отличий PNG вне маски

`scripts/compare_image_mask.py` — автономная локальная проверка изменений
изображения вне маски. Сравнивает исходный PNG с результатом image-edit и
печатает метрики в stdout в виде JSON. Вердикта pass/fail нет, порогов нет,
решение о допустимости принимает вызывающая сторона.

Требования ко входным файлам (все три — локальные PNG).
- source и output — 8-битный RGB (RGB8, color type 2).
- маска — 8-битный grayscale (color type 0) со значениями строго 0 или 255.
- одинаковые размеры, один кадр, без прозрачности и без интерлейса.
- PNG без чанков цвета и метаданных (iCCP, gAMA, cHRM, sRGB, cICP, mDCV,
  cLLI, eXIf), с корректными CRC, одним IHDR, непустыми данными IDAT и без
  данных после IEND.
- Декодирование выполняет ImageMagick (`magick`) через stdin. Нужны
  установленный `magick` и Python 3 без сторонних пакетов.

Семантика маски.
- Белый (255) внутри маски — разрешённая область, изменения допустимы.
- Чёрный (0) снаружи маски — сохраняемая область, пиксели обязаны совпадать.
- Полностью белая маска — отказ: нет сохраняемых пикселей.

Запуск проверки.
```sh
python3 scripts/compare_image_mask.py source.png output.png mask.png
```

В JSON-отчёте есть поля `changed_pixels_outside_mask` (число изменённых
пикселей вне маски) и `max_rgb_channel_delta_outside_mask` (максимальная
абсолютная разность отличающегося канала). Exit-код 0 не означает 0 отличий,
он лишь подтверждает корректное выполнение проверки.

Smoke-тест.
```sh
npm run smoke:compare-image-mask
```
Тест создаёт синтетические PNG во временной директории и проверяет 16
сценариев без сети и без пользовательских данных.
