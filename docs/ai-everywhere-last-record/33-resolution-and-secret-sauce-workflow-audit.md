# Проверка высокого разрешения и `video_mmh3_SecretSauce_4K`

Дата: 2026-11-17<br>
Статус: 4K latent-refine реально сгенерирован и просмотрен по полнокадровому contact sheet; технически feasible, конкретный take не выбран, итоговый профиль качества клипа не зафиксирован.

## Что содержится в SecretSauce

Локальный файл: `<LAB_STORAGE_1>/comfyui/user/default/workflows/video_mmh3_SecretSauce_4K.json`.

Это большой UI-граф из нескольких независимых веток, а не готовый профиль клипа. В нём есть ветка MiniMax H3 `text_to_video` с canvas около 1.5 MP, Pika Flex LoRA и `SelfLiftH3Sampler`, использующим `minimax_h3_latent_upscaler_3d_fp16_V2.safetensors`. Эта ветка не содержит актуальный Ref2VA вход с DJ C02 RefMod. В workflow также есть отдельные `RH_DLSS5Enhance` выходы с настройкой `4K`: это постобработка кадра/видео, не нативное 4K-диффузионное рисование H3. Граф содержит чужие промпты, примеры и ветки разных режимов; напрямую запускать его для нашего шота нельзя.

Runtime preflight по текущему ComfyUI `/object_info` показал дополнительное расхождение: `SelfLiftH3Sampler` из загруженного графа отсутствует (`/object_info/SelfLiftH3Sampler` возвращает пустой объект). При этом доступны `MiniMaxH3DirectorSelfLift`, `MinimaxH3LatentUpscaler3D`, `LTXVSeparateAVLatent` и `LTXVConcatAVLatent`. Значит, сам high-resolution/SelfLift подход применим, но узел в старом графе нельзя считать текущим runtime-контрактом. Для QD-профиля потребуется отдельно проверенный граф на поддерживаемых узлах; 3D upscaler должен получать только video latent, сохраняя audio latent нетронутым до соединения.

Практический вывод: SecretSauce подтверждает локальную возможность исследовать три разных ступени — H3 canvas большего размера, 3D latent SelfLift, затем отдельный DLSS5 enhancement. Для нашего материала их нужно проверять раздельно и через QwenDirector-профили, сохраняя Ref2VA, Pika Flex и C02 RefMod. Наличие узлов и модели само по себе не подтверждает рабочий runtime DLSS5 или выигрыш в воспринимаемом качестве. Устаревший `SelfLiftH3Sampler` заменяется установленной сейчас связкой `MMH3LatentUpscaleWithModelParams` + `MMH3UltimateUpscale` + H3 temporal/spatial split params; она делает 3D latent lift и повторный sample по тайлам.

## Парное сравнение Pika Flex + C02 RefMod

Для DJ reaction создано два самостоятельных QwenDirector shot slot с одним still, одним C02 RefMod, одним текстом и seed `8111723`; отличие — canvas. Повторно использовался корректный локальный Ref2VA профиль, а не чужой T2V-граф.

| Версия | Размер | QD job | Результат | Локальный файл |
|---|---:|---|---|---|
| Control | 1344×768, около 1 MP | `0df19529-b4a8-450b-949a-b64cfb1e2bdd` | `a3516237-70e6-4c55-aa05-3a8dee7a26f2`, SHA-256 `9b7647ab425d304275dfd83f383abcb822fd457a61457d71ff995ead011f7260` | `references/visual/last-record/acts/act-1/scenes/LR-S04-private-listening/generated-candidates/LR-S04-DJ-REACTION-03-PikaFlex-C02-RefMod-1MP-control-source.mp4` |
| High canvas | 1632×928, около 1.5 MP | `67cccda1-9a24-4c4e-8d0d-ce3ea566bb9f` | `d9f32ec5-11d0-46b3-8aa9-388ada76940a`, SHA-256 `4ffc49a7dd0a908da7966d54bc0c820a0ce8fa45314afa7174409f07f033a518` | `references/visual/last-record/acts/act-1/scenes/LR-S04-private-listening/generated-candidates/LR-S04-DJ-REACTION-02-PikaFlex-C02-RefMod-1_5MP-source.mp4` |

Оба источника: 24 fps, 124 кадра, 5.167 s. 1.5 MP дубль при просмотре показывает цельное выразительное лицо, читаемую кожу/бороду и аккуратное размытие рядов пластинок. Но это не строгое пиксельное сравнение: смена сетки размера изменила композицию и долю лица в кадре, а новый seed на другом canvas не гарантирует совпадающий рисунок движения. У 1 MP лица крупнее; у 1.5 MP заметно больше магазинной среды. Нельзя объявить чистый прирост детализации только по этому A/B.

В обоих дублях виден один и тот же общий ход головы/взгляда вниз и обратно вверх. Это потенциально выразительная реакция, но она расходится с заданием на почти неподвижное лицо и удержанный eyeline. Оба оставлены как QC-кандидаты; ни один не назначен выбранным монтажным take. Перед возможным использованием проверить весь исходник на обычной скорости и вырезать только непрерывный фрагмент, если движение окажется драматургически точным.

## Следующий технический тест

Создана отдельная локальная адаптация профиля `Pika Flex + C02 RefMod + H3 3D latent upscale` на 4K-ориентир `3840×2176` для 5.167 s того же портретного шота. Сохранён отдельный граф и активирован отдельный QD profile; активный 1.5 MP профиль не изменялся. Кандидат основан на runtime-узлах `MMH3LatentUpscaleWithModelParams` + `MMH3UltimateUpscale` + H3 temporal/spatial split params; это 3D latent lift и повторный sample по тайлам, а не исходный DLSS5 post-process граф.

Фактический прогон 2026-11-17:

- QD profile `last-record-h3-pika-flex-refmod-lr-s04-reaction-4k-latent-refine-v1`, revision 1, active; graph SHA-256 `5782d64a91ef85cb3e5bc2dd2063c14c7bff763f5ef75171e8271b7fbdb08e29`. QD `/test` и read-only runtime/schema preflight прошли, RefMod-файл и 3D upscaler `.safetensors` найдены.
- Первая immutable job `f997a193-91f6-42b6-b0df-21e16cdb39db`, plan hash `dff8822a275fe89344d650685c7575b1dc7540bfdd74516ab88412d8a5077251`, завершилась до submit с `H3_VEDA_BOUNDARY_INVALID`: запущенный worker держал старый процесс с прежней классификацией графа. Worker перезапущен; ComfyUI не перезапускался.
- Две промежуточные jobs (`a0c6cb79-0d56-4f33-ac6c-f606ae81f1a1`, `1cfdd7d4-406d-4dd4-81da-5c88101a19a3`) ошибочно созданы без `adapterId: "comfyui"`: QD выбрал default `llama.cpp`, который в `/ready` отмечен optional/unavailable. Их `TypeError: fetch failed` не относился к ComfyUI/RefMod/4K graph. Первая отдельная ошибка `H3_VEDA_BOUNDARY_INVALID` действительно пришла от устаревшего worker; он был перезапущен после изменения H3 boundary logic.
- Рабочая job `d8f0dd90-9490-4723-aa9a-eb97127c1ca8`, plan hash `fedb0125b07e5d0ecfc52822ad93a989dce40626ce36d868405396b31c1308d0`, была создана с `adapterId: comfyui`, прошла QD approval/lease/fencing и завершилась `succeeded`. Attempt `f90afb72-391d-4ef0-8338-4e397f7bf9c1`; CAS asset `0dc33dd3-8beb-4e7b-8562-28c596668024`; CAS SHA-256 `14482963272fb1f3b58d19d0b80609466ab99d655f6d2c5cf7b5f41133579ad1`; manifest hash `3352c8533297b49e13b7b9d32e9e3adb5cf84521e3f92b4dfb374644178f1b79`. ComfyUI выполнил prompt за 375.07 s, без OOM; минимум свободной VRAM по QD execution evidence — около 0.80 GiB.
- Выход: H.264 3840×2176, 24 fps, 124 frames, 5.167 s, 14,848,717 bytes. Это 4K-oriented canvas; для UHD 3840×2160 предусмотрен симметричный вертикальный crop по 8 px. Сгенерированный AAC — не мастер; в клипе оставлять непрерывный исходный MP3.
- Source сохранён в CAS/ComfyUI output и локально: `references/visual/last-record/acts/act-1/scenes/LR-S04-private-listening/generated-candidates/LR-S04-DJ-REACTION-08-PikaFlex-C02-RefMod-4K-LatentRefine-v1-source.mp4`. Созданы contact sheets всех кадров и кадров с шагом 4, плюс пять кадров в 1920 px: `docs/ai-everywhere-last-record/qc/4k-secret-sauce/`.
- QC: просмотрены все 124 кадра в contact sheet и выделенные кадры почти в полном 4K размере. В видимых samples нет резких скачков идентичности и очевидных швов 2×2 тайлов; кожа/борода и ткань имеют читаемую детализацию. Ограничения: исходный keyframe и свет остаются заметно ярче требуемого ночного gritty look; видна слегка перешарпленная/синтетичная фактура; DJ делает выраженный наклон головы вниз-вверх вместо почти одного движения глаз. Полное playback-воспроизведение source не выполнялось. Статус — technical QC candidate, **не selected** и не утверждён пользователем.

Отдельный практический вывод: старый SecretSauce graph не является совместимым прямым QD profile; его UI-ветка 1.5 MP/T2V использует другой режим и stale SelfLift node. Отдельная latent-refine копия сохраняет H3 Ref2VA + Pika Flex + C02 RefMod и реально рендерит 4K-oriented video через QwenDirector. Рендер технически feasible, но повышение пикселей само по себе не исправляет освещение, performance или стилистику.

## DLSS5 post-process test на готовом source

Чтобы не повторять медленный H3/latent этап, добавлен отдельный QwenDirector `video-enhance` workbench: он принимает ровно один видео AssetVersion, записывает video binding в immutable plan, staging-ит его под текущий attempt, выполняется через штатные approval/lease/fencing и сохраняет результат через Comfy output → CAS. Граф: `VHS_LoadVideoPath → CreateVideo (24 fps, input audio) → RH_DLSS5Enhance → SaveVideo`. Профиль не изменяет H3 Ref2VA/latent profile. Новая локальная поддержка внесена в `apps/api`, `apps/worker` и `packages/workflow-adapters`; источник графа — `workflows/last_record_video_enhance_dlss5_natural_4k_v1.api.json`.

DLSS5-профиль `last-record-video-enhance-dlss5-natural-4k-v1`, hash `0467b9b8437fb514ceb7fe7525d6c2ce07be1c615d18546cb71739dd8bf952ea`, прошёл QD `/test` и live Comfy `/object_info`, затем активирован. Параметры: `4K`, `natural`, `intensity 0.65`, `tone 0.65`, `structure 1.25`, `skin 0.35`, `detail 0.65`, `color 0.6`, `motion auto`, sequential temporal mode. Существующий вход — CAS video `0dc33dd3-8beb-4e7b-8562-28c596668024`, SHA `14482963272fb1f3b58d19d0b80609466ab99d655f6d2c5cf7b5f41133579ad1`.

Фактический QD job `7622a996-fcd6-470e-aa38-5232f7753687`, plan hash `135d5073232f8a8325ed11147d1ad826b224f090f6dba824884b39d5fad400e2`, attempt `a844791e-802b-498d-a251-c181b5ee4f73`, успешен. Output AssetVersion `82e56845-d125-4976-8c71-d6adcf110c86`, SHA `523dca021b8fcb5f8b7ff549a9f4137ab9adf2eed6781015fbd4ee15dc2f54ee`; 3840×2176, 24 fps, 124 frames, 5.167 s, H.264 + AAC, 13,928,760 bytes. ComfyUI сохранил output в `qwendirector/7622a996-fcd6-470e-aa38-5232f7753687`; локальная копия — `references/visual/last-record/acts/act-1/scenes/LR-S04-private-listening/generated-candidates/LR-S04-DJ-REACTION-08-DLSS5-natural-4K-v1-source.mp4`. Фактическая обработка заняла примерно 4:02 на RTX 5090; OOM не было, минимум свободной VRAM по QD evidence — около 26.98 GB.

**Поправка по времени:** 4:02 — только измерение этого конкретного 124-кадрового видео и этой конфигурации. Пользователь сообщает, что `RH_DLSS5Enhance` в прежних прогонах проходил быстро. Поэтому этот единичный результат не считать стабильной скоростью DLSS5 и не приписывать ему всю задержку «долгого прогона»: отдельно смотреть длительность исходной H3/latent генерации, очереди и DLSS post-process на конкретной попытке. Перед массовым применением достаточно повторно сверить фактический runtime; качество и время оценивать раздельно.

QC: просмотрены contact sheet всех 124 кадров, выборочные кадры в полном разрешении и A/B crop кожи. Лицо/борода и цвет в целом сохраняются, резкой смены идентичности или новых тайловых швов не видно. При этом заметного уменьшения исходной мягкости нет; кожа в крупных кропах немного сглажена, а выраженный наклон головы из базового H3 source остался. Audio hash изменился на этапе `CreateVideo`/перекодирования, поэтому этот выход нельзя использовать как звуковой master; финальный клип сохраняет исходный MP3. Это ограничение не мешает визуальному сравнению кадров.

Итог: технически DLSS5-видео проходит целиком через QD и даёт рабочий A/B. В этом сравнении заметного выигрыша качества не обнаружено, так что результат не выбран; это вывод о данном изображении, а не о постоянной скорости `RH_DLSS5Enhance`. Не считать DLSS take выбранным или исправлением H3 tile/acting issues; применять там, где отдельный исходник покажет понятный визуальный выигрыш.

Первая попытка (`f2129f97-cb7c-4ac0-8d8f-8349984365f3`) штатно завершилась pre-submit ошибкой Comfy: `VHS_LoadVideoPath` отверг относительный input path. Worker переключён на абсолютный path в общем `QWEN_COMFY_INPUT_ROOT`; повторная попытка прошла. Исходные видео и MP3 не перезаписаны.

## Provenance и ограничения

- High-canvas workflow profile: `last-record-h3-pika-flex-refmod-lr-s04-reaction-15mp-v1`, revision 1; graph SHA-256 `09163577662310b27eed715519574697f03ecb00f711e370a3e24c31a30ec526`. Отдельный 4K latent-refine profile: `last-record-h3-pika-flex-refmod-lr-s04-reaction-4k-latent-refine-v1`, revision 1; graph SHA-256 указан выше.
- Базовый image asset для обеих задач был восстановлен в CAS без изменения RGB-пикселей и прикреплён к тому же QwenDirector project; pixel hash `ddaf99ed8b8dac4a03dd8c81281d2eafa74a04eae6d0d9d8c91a4ef92ee4b6d2`.
- `/ready` перед generation был `ready/degraded` только из-за optional llama.cpp; ComfyUI/storage были доступны. QD и Comfy queue освобождены после завершения job. Сгенерированный H3 audio stream не является мастер-аудио клипа; master не менялся.
- Ни один кадр не считается пользовательски принятым или финальным. Нет финального монтажа, picture lock или экспорта.
