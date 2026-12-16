# Storyboard Agent (внешняя зависимость)

Интеграция с агентом раскадровки реализована как мост к ВНЕШНЕЙ
зависимости: код агента в этот репозиторий не копируется и не
вендорится.

## Как работает

- `apps/api/src/storyboard-config.ts` — конфигурация только из
  окружения сервера; клиент не передаёт путей, URL и токенов.
- `apps/api/src/storyboard-bridge.ts` / `storyboard-routes.ts` —
  маршруты `/v1/storyboard/*`; очередь, таймауты, лимиты изображений.
- `scripts/storyboard_bridge.py` — тонкий мост: импорт upstream-расширения
  через `sys.path`, запуск операций, ограничение доступа к каталогам.
- `scripts/smoke_storyboard_bridge.mjs` / `.py` — smoke моста и
  конфигурации.

## Переменные (см. `.env.example`)

Конфигурация — `apps/api/src/storyboard-config.ts`, только из окружения
сервера. Обязательно даже в ручном режиме: `QWEN_STORYBOARD_ENABLED=1`,
`QWEN_STORYBOARD_ROOT`, `QWEN_STORYBOARD_PYTHON` и
`QWEN_STORYBOARD_MODEL` (имя модели можно placeholder — анализ сам не
вызовется); `QWEN_STORYBOARD_URL` — только loopback.

| Переменная | Назначение |
|---|---|
| `QWEN_STORYBOARD_ENABLED` | `1`/`true` включает; иначе 503 `STORYBOARD_DISABLED` |
| `QWEN_STORYBOARD_ROOT` | абсолютный каталог upstream-расширения (обязательно) |
| `QWEN_STORYBOARD_PYTHON` | абсолютный путь к интерпретатору (обязательно; venv) |
| `QWEN_STORYBOARD_DATA` | каталог данных вне Git (опционально) |
| `QWEN_STORYBOARD_URL` | OpenAI-совместимый сервер; ТОЛЬКО `http://127.0.0.1[:порт][/v1]` |
| `QWEN_STORYBOARD_MODEL` | имя модели (vision и text); обязательно и в ручном режиме (можно placeholder) |
| `QWEN_STORYBOARD_API_KEY_ENV` | имя переменной окружения с ключом (не ключ) |

Python-зависимости — из `requirements.txt` upstream-расширения: aiohttp,
numpy, opencv-python-headless, Pillow>=10.1, psutil; ставьте в venv,
интерпретатор venv укажите в `QWEN_STORYBOARD_PYTHON`.

## Этап

На текущем этапе это API-маршруты (`/v1/storyboard/*`); UI-панель
раскадровки не заявляется — не обещайте её до личной проверки.

## Источник и границы

Расширение берите из официального источника (репозиторий расширения);
сам ComfyUI — `https://github.com/comfyanonymous/ComfyUI`. На случай
отдельной GPU-машины: не храните секреты в браузере и не публикуйте
порты модели/рендер-машины наружу.

## Безопасность

- Значения конфигурации не логируются и не возвращаются целиком —
  наружу идут только булевы флаги.
- Нелоопback URL модели отклоняются; загрузка изображений ограничена
  по байтам и пикселям; доступ к файлам — внутри каталога данных.
- По умолчанию функциональность выключена.
