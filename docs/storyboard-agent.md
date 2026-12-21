# Storyboard Agent (внешняя зависимость)

Раскадровка — отдельный вход студии: доска планов связывается с проектом,
промпты шотов пишутся шестью секциями H3, генерация идёт через штатную
очередь Director (`/v1/director/jobs`), а не через прямые отправки в
ComfyUI. Интеграция — мост к ВНЕШНЕЙ зависимости: код агента в репозиторий
не копируется.

## Вход: конфигурация только из окружения сервера

Клиент не передаёт путей, URL и токенов; значения не логируются и не
возвращаются целиком — наружу идут только булевы флаги (`/v1/storyboard/status`).

| Переменная | Назначение |
|---|---|
| `QWEN_STORYBOARD_ENABLED` | `1`/`true` включает; иначе 503 `STORYBOARD_DISABLED` |
| `QWEN_STORYBOARD_ROOT` | абсолютный каталог upstream-расширения (обязательно) |
| `QWEN_STORYBOARD_PYTHON` | абсолютный путь к интерпретатору моста (обязательно; venv с `requirements.txt` расширения) |
| `QWEN_STORYBOARD_DATA` | каталог данных досок вне Git (опционально; по умолчанию `.data/storyboards`) |
| `QWEN_STORYBOARD_URL` | OpenAI-совместимый сервер модели; ТОЛЬКО `http://127.0.0.1[:порт][/v1]` |
| `QWEN_STORYBOARD_MODEL` | имя модели (vision и text); в ручном режиме можно placeholder |
| `QWEN_STORYBOARD_API_KEY_ENV` | имя переменной окружения с ключом (не ключ) |
| `QWEN_STORYBOARD_TIMEOUT_MS` / `QWEN_STORYBOARD_OP_TIMEOUT_MS` | таймауты долгой/быстрой операции |
| `QWEN_STORYBOARD_MAX_IMAGE_BYTES` | лимит PNG/JPEG (по умолчанию 12 MiB; `/status` отдаёт его в `maxImageBytes`) |
| `QWEN_STORYBOARD_MOTION` | `1` включает контур продолжения `previous_shot` в подготовке серии; без него такие планы честно ждут (`waiting-previous`) |

## Действия (маршруты `/v1/storyboard/*`)

- Доски: создание (пример/чистая/своё PNG/JPEG), чтение, утверждение,
  экспорт плана; разбор доски через локальную модель (операции с очередью
  и отменой).
- Шоты: черновики, промпты (шесть секций H3 с `expectedBasis`), референсы
  (кроп из исходника, детальный референс), режим продолжения
  (`previous_shot`).
- `POST .../prepare` — явная подготовка плана/серии: задачи создаются
  только в `awaiting_approval` и только для реально готовых планов;
  повтор идемпотентен (digest, включает текущий runId и assetVersionId
  предыдущего тейка), stale-входы отклоняются `expectedInputHash`
  (409 `STALE_INPUT`). Автоматического approve нет. Контуры `previous_shot`
  включаются только `QWEN_STORYBOARD_MOTION=1`.
- `POST .../director-link` — ручная связь шота доски с шотом/задачей
  Director (локальный индекс; слияние полей, null/отсутствие поля —
  «не менять»). Явная смена jobId или shotId на другое значение
  инвалидирует digest авто-созданной задачи prepare: следующий prepare
  не вернёт skip-existing для чужой задачи/шота, а создаст новую;
  повтор без фактической смены ссылки сохраняет идемпотентность.
- `POST .../shots/:shotKey/import-take` — готовый ролик проекта как текущий
  тейк: только проверенный `assetVersionId` (принадлежность проекту и
  CAS-хеш проверяет сервер), локальный ffprobe без сети; переиспользование
  дубля — лишь если basis совпал и тейк текущий. Работает без AI/ComfyUI.
  Логику моста (`cmd_import_take`) покрывает автономный дым
  `smoke:storyboard-import-python` (фейковое хранилище; не подтверждает
  настоящий upstream StoryboardStore).
- Сборка: `/assemble` (локальный ffmpeg, provenance), скачивание MP4,
  JSON-экспорт.
- UI-редактор (`apps/web`) открывается из студии и работает только с
  этим API; в демо-режиме (`npm run demo`) моста нет — `/status` честно
  `disabled`.

## Continuation `previous_shot` на хосте ComfyUI

Граф предыдущего шота ведёт хвост предыдущего клипа через ноды
`MiniMaxH3MotionContext` / `MiniMaxH3MotionContextTrim` установленного
расширения ComfyUI-H3-Motion-Context. Репозиторий этот код НЕ копирует:
`scripts/storyboard_motion_nodes.py` — тонкий файл для каталога
`custom_nodes` ComfyUI, который

- берёт путь к установленному расширению только из переменной окружения
  хоста `QWEN_MOTION_CONTEXT_ROOT` (абсолютный путь к каталогу расширения,
  где лежит его `nodes.py`);
- импортирует только модуль `nodes` через синтетический namespace-пакет
  (без загрузки `__init__.py` расширения, поэтому дополнительные ноды и
  HTTP-маршруты расширения не регистрируются);
- отдаёт ровно два класса: `MiniMaxH3MotionContext` и
  `MiniMaxH3MotionContextTrim`;
- при незаданной переменной, отсутствующем каталоге или сбое импорта даёт
  пустой маппинг: ComfyUI стартует как обычно, а подготовка серии
 previous_shot честно ждёт.

Статус: подключение реализовано; контракты подготовки/импорта и проводки
`previous_shot` покрыты smoke-проверками (`smoke:storyboard-jobs`,
`smoke:storyboard-ui`); генерация на GPU через новый маршрут НЕ проверялась.

Как включить (кратко):

1. Установите расширение движения
   [`ComfyUI-H3-Motion-Context`](https://github.com/NikoDemon80/ComfyUI-H3-Motion-Context)
   на хост ComfyUI и задайте `QWEN_MOTION_CONTEXT_ROOT=<каталог расширения>`.
2. Скопируйте `scripts/storyboard_motion_nodes.py` в `custom_nodes` ComfyUI.
3. В API задайте `QWEN_STORYBOARD_MOTION=1` — контур `previous_shot`
   включается в подготовке серии; без него такие планы честно ждут
   (`waiting-previous`).

Основа раскадровки (доски, промпты, референсы) —
[`ComfyUI-Storyboard-Agent`](https://github.com/ai2764/ComfyUI-Storyboard-Agent);
`QWEN_STORYBOARD_ROOT` указывает на его каталог.

## Ограничения (честно)

- `previous_shot` требует готового ТЕКУЩЕГО тейка предыдущего плана —
  реально импортированного видео проекта (проверяются принадлежность
  проекту, тип `video/*`, sha256 и холст: тот же или вдвое больше при
  Steppe ×2). Хвост — 22 кадра или 5; если тейк короче, размеры не
  совпадают или файла нет, серия ждёт (`waiting-previous`) с ясной
  причиной, ложная задача не создаётся.
- Как предыдущий тейк попадает в генерацию (простыми словами): воркер
  скачивает байты тейка из хранилища Director по API и загружает их в
  каталог входных файлов ComfyUI под именем своей попытки, после чего
  это имя подставляется в узел `LoadVideo` графа; абсолютные пути
  наружу не раскрываются. Исполнение на GPU дополнительно требует
  установленного расширения движения на хосте ComfyUI
  (`QWEN_MOTION_CONTEXT_ROOT`) и `QWEN_STORYBOARD_MOTION=1` в API —
  без них честное ожидание.
- Доска и очередь — разные сущности: утверждение доски не утверждает задачу.
- Upstream-расширение берите из официального источника; не публикуйте
  порты модели/рендер-машины наружу и не храните секреты в браузере.

### Пределы: что держит один инстанс API, а чего не держит

Честная граница: перечисленное ниже — пределы ОДНОГО процесса API
(инстанса). Это не межпроцессные гарантии: внутрипроцессная
сериализация ничего не гарантирует между процессами.

- Импорт тейка (`import-take`): ролик до 512 МиБ и до 600 секунд
  читается в память API целиком — сверка CAS-хеша выполняется до записи
  файла. Это осознанный предел формата хранилища: при нескольких
  параллельных импортах память складывается. Запись файла на диск и
  ffprobe асинхронны (отдельный процесс, тайм-аут 30 с): цикл событий
  API не блокируется, другие запросы (в том числе heartbeat воркера)
  продолжают обслуживаться.
- Изображения досок: лимит байтов `QWEN_STORYBOARD_MAX_IMAGE_BYTES`
  (по умолчанию 12 МиБ) и лимит пикселей — пределы одного запроса
  инстанса.
- `prepare`/`import-take` сериализуются блокировкой доски и записью
  `index.json` ТОЛЬКО в пределах одного процесса API: параллельные
  prepare одной доски не дублируют сцену и не теряют ссылки;
  `POST …/director-link` сериализован той же блокировкой доски и
  перечитывает индекс внутри неё — подтверждённая ссылка не затирается
  финальной записью prepare (для того же shotKey результат последней
  явной мутации совпадает с ответом 200; исключение внутри секции не
  оставляет блокировку зависшей).
  МЕЖПРОЦЕССНОЙ защиты нет — не запускайте несколько экземпляров API
  на один `QWEN_STORYBOARD_DATA`: иначе возможны дубли сцен и потеря
  ссылок индекса.

## Команды и проверки

```sh
node --import tsx scripts/smoke_storyboard_jobs.mjs   # граф H3, серия, контракты
node --import tsx scripts/smoke_storyboard_ui.mjs     # чистые функции редактора
# маршруты подготовки/импорта (заглушка моста и Director-адаптера; ffmpeg
# нужен только для секции import-take, без него она честно помечается
# пропущенной):
node --import tsx scripts/smoke_storyboard_prep_routes.mjs
# мост (требует QWEN_STORYBOARD_ROOT, QWEN_STORYBOARD_PYTHON с Pillow,
# временный каталог данных; БД не нужна — QWEN_STORAGE=memory задаётся
# внутри дыма до импорта приложения):
node --import tsx scripts/smoke_storyboard_bridge.mjs
# автономный регресс РЕАЛЬНОЙ cmd_import_take моста: импорт стандартным
# importlib, фейковое хранилище во временном каталоге; не требует
# QWEN_STORYBOARD_ROOT/Pillow/сети/БД/GPU/ffmpeg. ВНИМАНИЕ: фейк НЕ
# подтверждает настоящий upstream StoryboardStore — проверяется только
# логика моста (дедупликация, provenance, отказы границ, cleanup):
python3 scripts/smoke_storyboard_import_take.py  # == npm run smoke:storyboard-import-python
# тонкий модуль нод движения (без ComfyUI-зависимостей должен импортироваться
# и давать пустой маппинг при незаданном QWEN_MOTION_CONTEXT_ROOT):
python3 -c "import scripts.storyboard_motion_nodes as m; assert m.NODE_CLASS_MAPPINGS == {}, m.NODE_CLASS_MAPPINGS"
# PostgreSQL-путь createDirector (только отдельная пустая *_test-БД,
# QWEN_TEST_DATABASE_URL на loopback; без mock-репозитория и без ComfyUI):
QWEN_TEST_DATABASE_URL=postgresql://… node --import tsx scripts/smoke_storyboard_pg_jobs.mjs
```

Состав экспорта: `scripts/smoke_storyboard_{ui,jobs,prep_routes,pg_jobs}.mjs`, тонкий модуль
`scripts/storyboard_motion_nodes.py` и образец графа
`workflows/storyboard_pika_steppe.api.json` (плоский API JSON) включаются
в публичный репозиторий; проверки запускаются командами выше.
