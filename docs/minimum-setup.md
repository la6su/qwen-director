# Минимальная настройка и режимы работы

Документ для нового разработчика: что нужно минимум, как запустить UI-демо
и как включать более глубокие режимы по мере необходимости. Главный путь —
чистый Mac с git и node/npm: **0 моделей, 0 GPU, без Docker, Python,
ComfyUI, ключей и аккаунтов** — только для режима «UI демо».

Реально проверено на macOS (Node.js 26.13.1, npm 11.20): `npm ci`,
`npm run typecheck`, `npm run build:web`. Установки (Docker, Python,
ffmpeg, ComfyUI) — только по желанию, под выбранный режим.

## Быстрый старт (UI демо)

```sh
git clone <ваш-fork> qwendirector
cd qwendirector
npm ci
npm run demo
```

Демо-сервер поднимает текущий UI на `http://127.0.0.1:5174`. Прямая
ссылка на редактор Аниматик с нейтральной автомобильной демо-сценой
(три шота):
`http://127.0.0.1:5174/?project=demo-car-scene&view=animatic`
(корень — студия; точную ссылку печатает консоль). Переопределение
порта для QA: `QWEN_DEMO_PORT=<порт> npm run demo`. Остановка — Ctrl+C.

Что важно про демо:

- Все данные — синтетические; превью-кадры шотов — сгенерированные
  заглушки просмотра, а не результаты генерации.
- Любой GET из демо-каталога работает; мутации и неизвестные маршруты
  честно отвечают `DEMO_READ_ONLY` (демо — только чтение).
- `/ready` честно отвечает `not_ready`: генерационный путь (ComfyUI) в
  демо отсутствует. `/v1/storyboard/status` — `disabled`.
- Никаких запросов к реальным API, БД, GPU, токенам и `.env`. Демо —
  отдельный синтетический сервер внутри Vite-процесса: это не API и не
  память БД; реального MP4-экспорта/записи и StoryBoard в демо нет.
- Smoke-проверка контрактов демо: `npm run smoke:dev-demo`.

## Режимы работы

| Режим | Что нужно | Команды/настройка | Результат |
|---|---|---|---|
| UI демо | git + node/npm; 0 моделей, 0 GPU, без Docker/Python/ComfyUI/ключей/аккаунтов | `npm ci`, `npm run demo` | UI + Аниматик на 127.0.0.1:5174, синтетический read-only каталог |
| Полноценная разработка API и проекта | node/npm + PostgreSQL (пустая БД); опционально Docker | переменные `DATABASE_URL` и `QWEN_STORAGE=postgres` в терминале (`.env` не подхватывается автоматически); `npm run db:migrate`; `npm run dev:api` + `npm run dev:web` | Реальный API с каталогом, задачами и CAS; хранилище — ваша БД |
| Блокинг аниматика в видео | запущенный реальный API + `ffmpeg`/`ffprobe` в PATH на хосте API | `npm run smoke:animatic-export` | Экспорт аниматика в MP4; GPU и модели не нужны |
| Storyboard Agent, ручной режим | venv Python 3.10+ и внешнее upstream-расширение; модели не нужны | `QWEN_STORYBOARD_ENABLED=1`, `QWEN_STORYBOARD_ROOT`, `QWEN_STORYBOARD_PYTHON`, `QWEN_STORYBOARD_MODEL` (можно placeholder), `QWEN_STORYBOARD_DATA` | API-маршруты досок (blank/example) без LLM-анализа; UI не заявлен |
| Storyboard Agent с анализом | всё из ручного режима + одна loopback vision-модель (OpenAI-compatible) | + `QWEN_STORYBOARD_URL` (только `http://127.0.0.1[:порт][/v1]`), `QWEN_STORYBOARD_MODEL`, `QWEN_STORYBOARD_API_KEY_ENV` | Анализ досок через локальную модель; отдельный ComfyUI не нужен |
| Рендер при наличии ComfyUI на отдельной машине | GPU-машина с ComfyUI; worker с исходящим соединением к API | `COMFYUI_URL` — адрес ComfyUI на рендер-машине; worker запускается там, где должен исполнять | Реальная генерация через графы workflow; на Mac — без весов и без публикации портов |

Подробности по режимам — ниже; полный список переменных — `.env.example`.

## Полноценная разработка с пустой PostgreSQL

`npm run dev:api` по умолчанию включает `QWEN_STORAGE=postgres` и
`DATABASE_URL=postgresql:///qwendirector` (локальный сокет). `.env`
автоматически не подхватывается — переменные задавайте в терминале.

Однократно поднимите dev-БД (Docker, порт 54329) и запустите API в
ОДНОЙ вкладке терминала (macOS):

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

Во второй вкладке:

```sh
npm run dev:web       # http://127.0.0.1:5173, прокси /v1 -> API
```

`POSTGRES_PASSWORD` — пароль БД; он не путается с `QWEN_API_TOKEN`
(Bearer-токен API; задаётся отдельно, если нужен).

Подойдёт и ваш обычный PostgreSQL: экспортируйте `DATABASE_URL` и
`QWEN_STORAGE=postgres` в терминале перед `npm run dev:api`.
Хранилище `QWEN_STORAGE=memory` — без БД; подходит для большинства
smoke-тестов (каталог в памяти не сохраняется между перезапусками API).

## ffmpeg для экспорта аниматика в MP4

Экспорт блокинга в MP4 делает реальный API: API-процесс запускает
`ffmpeg`/`ffprobe` через PATH на хосте API. Нужны запущенный API
(команды выше) и установленный `ffmpeg` (установка — на ваше усмотрение,
например `brew install ffmpeg`). GPU и модели для экспорта блокинга не
нужны. В read-only демо реального MP4-экспорта/записи нет.
`npm run smoke:animatic-export` проверяет экспорт (тоже нужен
`ffmpeg`/`ffprobe` в PATH).

## Storyboard Agent (ручной и с анализом)

Storyboard Agent — отдельная внешняя зависимость: в репозиторий её код не
копируется. API-часть (мост `scripts/storyboard_bridge.py` + маршруты
`/v1/storyboard/*`) работает с upstream-расширением, которое вы
размещаете локально сами; берите его из официального источника
(репозиторий расширения; сам ComfyUI —
`https://github.com/comfyanonymous/ComfyUI`).

Конфигурация — `apps/api/src/storyboard-config.ts`, только из окружения
сервера. Обязательно даже в ручном режиме: `QWEN_STORYBOARD_ENABLED=1`,
`QWEN_STORYBOARD_ROOT`, `QWEN_STORYBOARD_PYTHON`, `QWEN_STORYBOARD_MODEL`
(в ручном режиме имя можно placeholder — анализ сам не вызовется);
`QWEN_STORYBOARD_URL` — только loopback `http://127.0.0.1[:порт][/v1]`.

```sh
QWEN_STORYBOARD_ENABLED=1
QWEN_STORYBOARD_ROOT=/абсолютный/путь/до/upstream/расширения
QWEN_STORYBOARD_PYTHON=/абсолютный/путь/до/python
QWEN_STORYBOARD_MODEL=placeholder
QWEN_STORYBOARD_DATA=/каталог/данных/вне/git   # опционально
```

Python-зависимости — из `requirements.txt` upstream-расширения:
aiohttp, numpy, opencv-python-headless, Pillow>=10.1, psutil. Ставьте их
в venv; интерпретатор этого venv укажите в `QWEN_STORYBOARD_PYTHON`.
Без модели доска создаётся как blank/example; операции анализа требуют
модель (см. ниже).

На текущем этапе это API-маршруты; UI-панель раскадровки не заявляется —
не обещайте её, пока не проверите поведение лично.

Режим с анализом — добавьте к ручному:

```sh
QWEN_STORYBOARD_URL=http://127.0.0.1:8080/v1   # только loopback, OpenAI-compatible
QWEN_STORYBOARD_MODEL=<имя одной vision-модели>
QWEN_STORYBOARD_API_KEY_ENV=<имя_переменной_окружения_с_ключом>
```

Пример без отдельного ComfyUI: анализ выполняет одна loopback
vision-модель (например, локальный OpenAI-compatible сервер с vision
моделью); ComfyUI в этом режиме не участвует. Ключ задавайте через имя
переменной окружения (`QWEN_STORYBOARD_API_KEY_ENV`), а не значением в
конфиге; значения секретов не логируются. Не храните секреты в браузере
(UI/localStorage) и не публикуйте порты модели наружу.

## Рендер через worker при ComfyUI на отдельной машине

Реальная генерация выполняется адаптером ComfyUI на машине с GPU.
Рекомендации для Mac-разработчика:

- ComfyUI запускается на рендер-машине; `COMFYUI_URL` указывает на него
  из конфигурации API/worker. На Mac — никаких весов моделей.
- Worker соединяется с API исходящим соединением; публикация портов
  (включая порты ComfyUI) не требуется и не рекомендуется.
- Токены и ключи не демонстрируются и не коммитятся: `QWEN_API_TOKEN`
  (если задан) — Bearer-токен на все `/v1/*`; задавайте его через
  переменные окружения. Не храните секреты в браузере (UI/localStorage)
  и не публикуйте порты рендер-машины.
- Проверяйте состав графа до рендера: один workflow, явные входы и
  модели (см. ниже), без «всего подряд».

## Один workflow — не загружайте всё

Выбирайте ОДИН workflow под задачу и скачивайте только его файлы.
Точный перечень файлов и классов для конкретного графа печатает
офлайн-скрипт (ничего не скачивает, читает только локальный JSON):

```sh
npm run models -- workflows/solar_blocking_h3_steppe.api.json
npm run models -- workflows/qwen_image_2.1_text_to_image.api.json
```

Вывод показывает: какие файлы весов нужны и в какой каталог ComfyUI
(`models/<папка>`) их класть, какие классы нод требуют расширений, и
какие файловые входы графа нужно подключить.

### Минимальный перечень по реальным графам

Все пути — относительно каталога `models/` вашего ComfyUI.
Современный ComfyUI: диффузионные модели — `models/diffusion_models/`,
текстовые энкодеры — `models/text_encoders/`; традиционные алиасы —
`models/unet/` и `models/clip/` (работают оба варианта; ниже указаны
новые пути). Веса
сторонние: скачивайте вручную из официальных источников, соблюдая
лицензии; этот репозиторий не содержит загрузчиков и не скачивает веса
автоматически. Чисел VRAM/зависимностей и результатов генерации этот
документ не заявляет.

**Solar H3 Steppe** — `workflows/solar_blocking_h3_steppe.api.json`
(обязательный набор этого графа):

| Каталог | Файл | Роль |
|---|---|---|
| `models/diffusion_models/` (алиас `unet/`) | `Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors` | диффузионная модель |
| `models/text_encoders/` (алиас `clip/`) | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` | текстовый энкодер |
| `models/vae/` | `minimax_h3_video_vae_fp16.safetensors` | VAE |
| `models/loras/` | `solarrenderer_control_lora.safetensors` | LoRA управления (обязательна для графа) |
| `models/loras/` | `pika_h3_flex_ref2va_v1_bf16.safetensors` | LoRA Pika Flex (в графе) |
| `models/latent_upscale_models/` | `steppe_h3_video_259M_4step.safetensors` | Steppe-апскейлер ×2 |

Ноды: расширение SolarRenderer (`SolarRendererModel`,
`SolarRendererConditioning`, `SolarRendererLoraLoader`) и
ComfyUI-Steppe (`SteppeLoadUpscaler`, `SteppeUpscaleLatent`); сверьте
наличие с `/object_info` вашего ComfyUI.

**Pika Flex, 6 шагов — местный граф (refmod)** —
`workflows/h3_pika_flex_refmod_lr_s04_listen_v1.api.json` (в публичном
каталоге префикс проекта снят; сэмплирование `lcm` + `ManualSigmas`
из 7 значений = 6 шагов):

| Каталог | Файл | Роль |
|---|---|---|
| `models/diffusion_models/` (алиас `unet/`) | `minimax_h3_ref2va_pruned_int8_convrot.safetensors` | диффузионная модель |
| `models/text_encoders/` (алиас `clip/`) | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` | текстовый энкодер |
| `models/vae/` | `minimax_h3_video_vae_int8_convrot.safetensors` | VAE видео |
| `models/vae/` | `minimax_h3_audio_vae_fp32.safetensors` | VAE аудио |
| `models/loras/` | `pika_h3_flex_ref2va_v1_bf16.safetensors` | LoRA Pika Flex |

Ноды: ноды MiniMax H3 (`MiniMaxH3ReferenceToVideo`,
`MiniMaxH3RefModsLoader`, `MiniMaxH3RefModApply`) — сверьте пакет
расширения через `/object_info`. RefMod — не скачиваемый вес: он
создаётся локально графом `workflows/h3_refmod_create.api.json`
(ему нужны `models/vae/minimax_h3_video_vae_int8_convrot.safetensors`
и тот же энкодер).

**Pika Flex, 6 шагов — внешний пример из upstream (отдельный путь).**
В каталоге `examples/` upstream-расширения есть пример
`pika-six-step.json`. Он ОТЛИЧАЕТСЯ от местного графа
`workflows/h3_pika_flex_refmod_lr_s04_listen_v1.api.json`: местный
граф строится на нодах MiniMax H3 и локально создаваемом RefMod,
а пример `pika-six-step.json` — на стандартных загрузчиках и нодах
расширения (сэмплирование `lcm` + `ManualSigmas` из 7 значений =
6 шагов). Пример весов `pika-six-step.json`:

| Каталог | Файл | Роль |
|---|---|---|
| `models/diffusion_models/` (алиас `unet/`) | `Minimax-h3_Singularity_ref2va_Pruned_v1.3_int8.safetensors` | диффузионная модель (UNETLoader) |
| `models/text_encoders/` (алиас `clip/`) | `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` | текстовый энкодер (CLIPLoader, тип `minimax`) |
| `models/vae/` | `minimax_h3_video_vae_fp16.safetensors` | VAE видео |
| `models/vae/` | `minimax_h3_audio_vae_fp32.safetensors` | VAE аудио |
| `models/loras/` | `pika_h3_flex_ref2va_v1_bf16.safetensors` | LoRA Pika Flex (LoraLoaderModelOnly) |

Обязательные компоненты примера: ноды расширения
(`StoryboardAgentWorkspace`, `ShotWorkspaceInterface`,
`ShotWorkspaceH3Encode`) плюс стандартные `UNETLoader`, `CLIPLoader`,
`VAELoader` ×2, `LoraLoaderModelOnly`, `BasicGuider`, `RandomNoise`,
`KSamplerSelect`, `ManualSigmas`, `SamplerCustomAdvanced`, `VAEDecode`,
`VAEDecodeAudio`, `CreateVideo`, `SaveVideo`.

Не скачивайте веса обоих наборов сразу: выберите ОДИН путь —
местный граф с RefMod или upstream-пример. Конкретных URL весов не
приводим: скачивайте вручную из официальных источников, соблюдая
лицензии.

**Qwen Image 2.1 text-to-image** —
`workflows/qwen_image_2.1_text_to_image.api.json`:

| Каталог | Файл | Роль |
|---|---|---|
| `models/diffusion_models/` (алиас `unet/`) | `qwen_image_2.1_int8_convrot.safetensors` | диффузионная модель |
| `models/text_encoders/` (алиас `clip/`) | `qwen3vl_8b_int8_convrot.safetensors` | текстовый энкодер |
| `models/vae/` | `qwen_image_2.1_vae_bf16.safetensors` | VAE |

**Опционально: Steppe Wan ×2 (цепочка Qwen-IMAGE → Wan-апскейл)** —
надстраивается над Qwen-графом (`applySteppeUpscaleToGraph`); отдельный
граф не требуется:

| Каталог | Файл | Роль |
|---|---|---|
| `models/latent_upscale_models/` | `steppe_wan_2_1_200M_1step.safetensors` | Steppe-апскейлер ×2 |
| `models/vae/` | `wan_2.1_vae.safetensors` | VAE Wan для цепочки |

Эта цепочка — опция: без неё Qwen-граф работает сам по себе.

### Обязательное и опциональное

- Обязательное: файлы и ноды выбранного вами одного графа (таблицы
  выше). Для демо-режима (`npm run demo`) — ничего: 0 моделей.
- Опциональное: цепочка Steppe Wan ×2, дополнительные LoRA, альтернативные
  графы из `workflows/` (архивные и экспериментальные — не трогайте без
  необходимости), llama.cpp-исполнитель, Docker для dev-БД.
- Никогда: не загружайте «все модели сразу» и не смешивайте LoRA разных
  семейств в одном графе без явной проверки графа (сначала вывод
  `npm run models`, затем schema/preflight профиля).

## Проверки

```sh
npm run typecheck                 # tsc для всех пакетов и apps/web
npm run build:web                 # production-сборка UI
npm run smoke:dev-demo            # контракты демо-сервера
npm run smoke:workflow-requirements # инспектор моделей
```

Полный список проверок — [CONTRIBUTING](../CONTRIBUTING.md) и
[документация тестов](testing.md).