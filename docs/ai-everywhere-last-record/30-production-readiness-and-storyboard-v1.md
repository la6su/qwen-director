# Производственная точка и storyboard anchors v1

Пути к локальным материалам указаны от корня проекта. Эти файлы хранятся отдельно от репозитория.

**Сверено:** 2026-11-17. **Текущий этап:** первая storyboard-кандидатура и два character portraits сгенерированы; пользователь принял оба portrait anchors, а shop frame требует улучшения и не locked. H3 video outputs, полная storyboard-покрывающая серия и выбранные локации ещё не получены. Этот документ переводит `05`/`08` в исполнимую структуру и не объявляет сценарий или локации locked.

> **Обновление 2026-11-18:** `37`/`38` superseded. Они неверно заставляли DJ сначала отыграть сет, который он уступает герою, и начинали клуб раньше музыкального возврата. Актуальная постановка — [`39-club-sequence-redirection-v2.md`](39-club-sequence-redirection-v2.md): клуб начинается около `01:59.188`; герой начинает отданный ему слот, DJ уходит; драматический центр — герой читает зал и продолжает работу. Старые строки клубной таблицы ниже — исторические; не использовать их как plan. Геометрия, выход, ось, точные аудио-точки и continuity остаются `UNVERIFIED`. Новые jobs не подготовлены.

## Актуальный источник и runtime

- Master: `references/audio/AI-EVERYWERE.mp3`; `ffprobe`: MP3, stereo, 44.1 kHz, 156.760813 s, 2,508,223 bytes; SHA-256 `8192c5f66a3e18993459522842760ade7335dccdb97cab0d276aaa3d0976865d`. Этот файл остаётся единственным soundtrack input. Новый conform не проводился; BPM/phase/слова и CUE-001…040 остаются candidate по kit.
- Текущий QwenDirector Project: `8dc7d22f-7e16-426c-b5f8-f897edb692b5`, отдельный от старого Project `88a4fdec-156b-4f4b-abd9-e04328a512e1`. В текущий проект добавлены новые reference assets; он также хранит тесты/исторические shots, которые не становятся материалом клипа автоматически.
- Последняя live-проверка этого production pass `2026-11-17T00:46:12Z`: `/ready=ready/degraded`; ComfyUI и storage обязательные/OK, llama.cpp optional/offline; `local-qwen` online. Runtime `/system_stats` и `/object_info` отвечали; RTX 5090 reported 6.72 GB free. Это snapshot, перед каждым новым job перепроверить.
- Активный первый кадр profile: `last-record-qwen-image21-opening-store-close-3ref-v1`, kind `image-edit`, revision 1, graph hash `993016330cd39198c15a6a14355bf65575e0341e929666abd7eaded9e71d4845`. Live workbench validation/runtime test passed: 19 nodes; входы точно `[470,472,473]` = shop layout, DJ source, crop того же DJ; граф содержит исходную VAE-ветку `VAEEncode`, а не пустой latent. Canvas базового source 1376×768; generation dimensions сверять по возвращённому файлу.
- В ходе диагностики несколько имён `active` не соответствовали исполнимому `image-edit`: профили `last-record-qwen-image21-identity-sheet-edit-v1`, `...character-refine-v1`, `...hero-fullbody-v2` и `...shop-photo-dual-reference-v1` отклонены read-only workbench test с `IMAGE_EDIT_BASE_VAE_LATENT_BRANCH_REQUIRED`. Для них одна лишь активность/hash не доказательство пригодности; не использовать без отдельного пересмотра графа.

## Первый storyboard job

| Поле | Значение |
|---|---|
| QD shot | `03799467-12d1-4e01-a59f-bde3bd6d1986`, `LR-S01-01A — Последний порядок / первый storyboard frame` |
| Job | `e96fce6e-2630-43d3-8d6c-f518597d3fda` |
| Состояние | `succeeded`; attempt `1eaa6723-5953-4643-b8a9-973dd0f1cbce` |
| Immutable plan hash | `56b0c7ad5bba490f5c7f4c23629260acf73043402fa78348052b62420c02a35c` |
| Profile | `last-record-qwen-image21-opening-store-close-3ref-v1` rev 1 / `993016330cd39198c15a6a14355bf65575e0341e929666abd7eaded9e71d4845` |
| Reference roles | Layout `15f5a940-8023-4e41-ae18-2a186d88fc99`; DJ source `72a2a669-d3cb-4778-b4fd-09a5bb395d77`; crop того же DJ `6403084d-c818-424d-af5a-71efde6d00ab` |
| Кадр | Один пожилой владелец, выравнивает реальные sleeves и расправляет загнутый край; герой ещё не в кадре. Средне-крупный боковой, руки/лицо читаемы, лампа прилавка + слабый холодный fill с улицы; надпись на blank notice только позднее композится отдельно |
| QC после получения | В полном размере магазинная глубина читается, но есть несколько людей, основной мужчина не совпадает с DJ identity, свет слишком ровный/яркий и интерьер повторяет reference composition. Пользователь считает общий кадр неплохим, но хочет качество выше. Не выбирать как сюжетный anchor; оставить только как shop-depth/layout candidate. |

**Следующий шаг:** пересобрать сцену с новой композицией, где изображение магазина отвечает только за глубину/материал, а DJ — за identity; подобрать image-generate или подходящий qualified image-edit graph и проверить bindings до нового immutable job. Не брать этот crowd-base кадр как continuity parent.

### Unified shop space — architectural reference candidate

По просьбе пользователя подготовлен самостоятельный лист `references/visual/last-record/production-design/record-shop-spatial-lock-v1.svg` и PNG. Он связывает в одной fictional географии top-down интерьерный план, южный фасад, основной interior section и две монтажные оси. Рабочая схема: две display windows + центральная стеклянная дверь; длинный центральный aisle; четыре низких bins; wall shelves; один rear counter и один deck на его восточном конце; bike снаружи рядом с фасадом. Ночные источники: основной потолочный свет выключен, небольшой warm practical у deck, улица почти чёрная. Габариты 4.8×9.2 м — условная production-design оценка, не факт о реальном здании.

Basis: Nick-D interior photo для логики прохода/рядов и ночная Sister Ray storefront photo только для пропорции стеклянного фасада. Это две отдельные research photos, сведённые в собственный вымышленный дизайн; ни точный Rough Trade/Sister Ray plan/brand, ни чужие обложки не копируются. Дизайн пока рабочий candidate, но он становится единственным пространственным контрактом для следующих S01/S03 кадрирований до пользовательской правки.

PNG layout imported into current Project as QD AssetVersion `942b5d22-ff83-4a89-b059-60f5e80b216b`, SHA-256 `77f04fa36f6b6243e176a284187e89e19b76b71e217b7163a73eeebd5e7e757a`; tags `shop-layout`, `interior-exterior-continuity`, `candidate-v1`; parents are local interior/exterior research AssetVersions `15f5a940-8023-4e41-ae18-2a186d88fc99` and `73837ef2-224b-466c-ae3e-f6f3a871df42`.

The user-review question exposed an actionable continuity error: text-only shutter candidate job `81e085ce-1c75-4f5d-9276-a8279e5f8e72` / output `7f24b264-af0e-4f08-b259-92ef8ae3a8c5` invented a front door/roller-shutter view without any shop input. It remains unselected, is not a layout anchor, and must not be used as a parent image. Do not generate another storefront view until the Qwen image-edit profile carries the new layout asset with the relevant real interior/photo and actor references in explicit ordered roles.

## Персонажные anchors, принятые пользователем

Две identity jobs выполнены через QD и оба portrait output пользователь подтвердил как удачные. Они пригодны как face/look anchors, но фактически получились single portraits, а не многопанельные angle sheets. Точные provenance, hashes и ограничения указаны в `29-scene-reference-audit.md`.

| Character | QD shot / job | Plan hash | Profile / graph hash | Проверяемый результат |
|---|---|---|---|---|
| `LR-C02` пожилой DJ | Shot `1d623b6d-0436-4db7-83d8-8b575546e626`; job `2f012813-226c-4f6d-8649-0ce3fdfd6b76`, `succeeded` | `4c7288061a3b6004f21c48c0f216edab1b609c5d132225ca8ef1c89e8269063c` | `last-record-qwen-image21-dj-identity-sheet-3ref-v1` rev 1; `99c2f4ec2ea6bab80fe729dcaf65e38d3d737fe8a2028ae261b4803d39c0a6ce` | CAS anchor `4d79b520-7033-4f35-bcf9-0221fd87fdd4`; пользователь принял. Macro face portrait; волосы/голова/гардероб сверять с оригиналом |
| `LR-C01` курьер | Shot `4e5a01a9-02bc-4e6c-a127-37bb52d71cb8`; job `cbc340b1-a80c-4273-9eed-bcff5746d45b`, `succeeded` | `f49b3b9a35bb4f1d58759fde593683d8e2f188c2a38c17e3628732a46a8ae593` | `last-record-qwen-image21-hero-identity-sheet-3ref-v1` rev 1; `5f2504d758aa4c443e93d7f7b0fab33db1a86bf4f28e025c4333f6743dc1e6bb` | CAS anchor `51dd8ca8-44fc-4a68-95b2-dacd5b382d93`; пользователь принял. Single portrait; braid rows читаются, source photo остаётся hair detail authority |

Перед video use сохранять оба approved portraits вместе с исходными identity sources; для неизвестных углов не считать портреты доказательством устойчивости, дробить сцену на отдельные простые планы.

### Статус первых трёх QD approvals

Все три ранее подготовленные jobs получили штатное approval по точным snapshot hashes, без повторных попыток; worker исполнил их последовательно. Для следующего кадра нужна новая задача с новым snapshot hash:

| Цель | Job ID | Snapshot hash | Profile |
|---|---|---|---|
| Открывающий storyboard frame, один DJ у полок | `e96fce6e-2630-43d3-8d6c-f518597d3fda` — succeeded, визуально не выбран | `56b0c7ad5bba490f5c7f4c23629260acf73043402fa78348052b62420c02a35c` | `last-record-qwen-image21-opening-store-close-3ref-v1` rev 1 |
| DJ face-detail anchor | `2f012813-226c-4f6d-8649-0ce3fdfd6b76` — succeeded, user-selected | `4c7288061a3b6004f21c48c0f216edab1b609c5d132225ca8ef1c89e8269063c` | `last-record-qwen-image21-dj-identity-sheet-3ref-v1` rev 1 |
| Courier face/braid anchor | `cbc340b1-a80c-4273-9eed-bcff5746d45b` — succeeded, user-selected | `f49b3b9a35bb4f1d58759fde593683d8e2f188c2a38c17e3628732a46a8ae593` | `last-record-qwen-image21-hero-identity-sheet-3ref-v1` rev 1 |

Результаты сохраняют QD provenance; только два portrait anchor выбраны, S01 frame не выбран. Подробная покадровая проверка недостающих интернет-референсов ведётся в `31-scene-reference-completion.md`.

## Storyboard anchor map всех сцен

Это семь основных кадров для первичного storyboard, а не полный список монтажных планов. У каждой сцены дальше появятся отдельные inserts/reactions и по одному действию на H3 source. Финальные границы 24 fps назначить после ручного conform. 2–4 s — начальная длина монтажа для каждого anchor, кроме осмысленного более длинного listen/hold; не равнять всё механически.

## Пересмотр LR-S02 после неудачных tunnel/drivetrain кадров

Пользователь требует deep night, почти чёрный выход из тоннеля, минимум приглушённого практического света и реальную глубину резкости. Затемнение само по себе не делает красивый кадр. Три Colindale image-edit jobs просмотрены в полном размере и оставлены unselected: `36a3c589-3283-4b79-9216-cb0dbb5216c7` → `78435937-643e-4884-a683-29df6a4b2bd0`; `2cb6a648-5046-4312-98e7-770cc0ac2264` → `6446e554-a1f6-4129-aec3-d9b1ef660930`; `ce1111ba-fbbd-4673-b56a-c66f8bed0ae1` → `4594260b-3ae4-478b-a0d3-4b93e0f74be0`. Последний профиль был read-only validated/runtime tested, 1536×864, 60 steps, denoise 0.52, две привязанные refs, graph hash `a072ee08b95f7536c6737e70332c0ea337de0fcb8c48c5ae3841aa8b07624e64`. Несмотря на prompt про почти чёрный выход и near-plane focus, output сохранил почти всю базовую фотографию; в нём остаются яркие светильники и нет убедительного optical focus falloff. Не продолжать тот же tunnel edit сериями.

Drivetrain macro job `c87f0b97-faaa-49c7-8fba-7dc0cb95e79b` → output `8d53b5a2-81ae-4a06-ad63-d7d42540b1e6`, unselected. Источник — crop всего 700×394 пикселя из пользовательского fixedgear `1280×960`; он был увеличен больше чем вдвое до 1536×864, после чего потеря исходной резкости стала видимой. Повторно не использовать увеличенную деталь как high-quality plate.

Вместо ещё одного общего background был подготовлен LR-C01 low-key face close-up: `references/visual/last-record/acts/act-1/scenes/LR-S02-night-route/hero-closeup-crops/LR-C01-face-deep-night-closeup-reference-v1.png`, 1536×864, downsampled из нативного 1700×1600 face-detail source. QD AssetVersion `27957baf-fba7-49b7-b2a3-463bb4a88616`, SHA-256 `c4ae5d4569a851afa8048df8a91f48c99de3a362c556129dcba91eb99343a60b`. При визуальной проверке как постановочной основы кадр оказался слишком тесным и наследует посторонний жест руки за головой; поездку не описывает. Не использовать как следующий storyboard frame. Сохранять только как вспомогательный identity/skin-detail reference; новый план маршрута должен иметь отдельную композиционную и action reference.

Для следующих ключевых крупных планов требовать исходный crop не ниже целевого frame resolution, выбирать один реальный фокусный слой и проверять его full-size. Не объявлять DOF только из-за текста в prompt. В широком establishing география может оставаться читаемой; в close/medium кадре 35–85mm equivalent, f/1.8–2.8 и осмысленная дистанция фокуса должны давать ясный sharp plane плюс мягкий near/far falloff. Эти числа — описание постановки, не обещание исполнения модели.

### LR-S01 shutter silhouette candidate — continuity reject

Qwen Image 2.1 job `81e085ce-1c75-4f5d-9276-a8279e5f8e72`, approved through the normal QD flow; output AssetVersion `7f24b264-af0e-4f08-b259-92ef8ae3a8c5`, SHA-256 `d4d77808c214ae361e2af2ff67e763e3016a7327238c8348d4394d603c3a554f`, 1376×768. Profile `last-record-qwen-image21-keyframe-16x9-v1`, graph hash `7f00250c5f1802e6fd2caec8bca5c49b56273890059ed8e51533ca8e4fc5ee0c`, image-generate, no image references. The image is a useful darkness/metal texture study, but it was prompted from text alone and invents a shuttered frontage. User correctly queried whether it matches the selected interior. It does not establish continuity with the existing Rough Trade-derived shop interior anchor: there is no shared identifiable entrance or shelf/aisle layout. Keep the output unselected and do not use it as the shop's establishing shot or scene source. The next opening frame must be built against the chosen shop layout, with a framing physically located inside that same layout; do not continue with another reference-free variation.

| ID / candidate window | Читаемое действие/изменение | Начальный кадр, камера, движение | Референсы и QC |
|---|---|---|---|
| `LR-S01-01` / 00:00–00:04 candidate | DJ заканчивает привычную работу с полками; видно, что он один и это настоящий магазин | Locked medium close side angle на его руки/лицо. Входной и выходной жесты — пальцы расправляют край бумажного sleeves; без push-in | Новый job `LR-S01-01A`; identity DJ из своего интернет фото, layout только из store ref. Одна фигура, натуральная кожа/волосы/руки; текст вывески позднее композит |
| `LR-S01-02` / 00:04–00:07 candidate | Последняя ночь читается через последние закрывающие действия владельца | Статичный insert: он завершает конкретную рабочую задачу или гасит последний торговый практикал; карточка/notice допустимы только если естественно существуют в выбранной локации | Не строить смысл сцены на читаемой генеративной графике; напечатанный текст — только отдельный композит при необходимости. Следующий кадр начинается движением педали |
| `LR-S02-01` / 00:10–00:16 candidate | Герой едет к знакомой лавке с единственной виниловой записью | Низкий боковой tracking справа налево/слева направо — выбрать один вектор на storyboard; один герой и полный bike профиль читаются | `fixedgear-bike.jpeg` sole geometry source; герой `7061987`; route photo только настроение. Bullhorn/fixed chain/DURA ACE; без второго райдера и чужих bike деталей |
| `LR-S02-02` / 00:16–00:21 candidate | Ночной ритм дороги становится телесным | Static low wheel/chain insert в фазе вращения; затем head-and-shoulder medium follow, другой масштаб/высота камеры | Не менять вектор, переднее/заднее колесо и одежду; один выразительный короткий insert, не повторять предыдущий wide ride |
| `LR-S02-03` / 00:33–00:40 candidate | Герой проходит дальний индустриальный район, ночь усложняет визуальный масштаб, не фабулу | Locked architectural wide с райдером как одной маленькой фигурой, затем lateral truck вдоль кладки, заканчивающийся на нём | Реальный industrial-light reference; никакой выдуманной погони/ворот/аварии/злой погоды. Лицо и bike сохраняют достаточно света |
| `LR-S02-04` / 00:43–00:53 candidate | Герой продолжает путь; проверка переноски подтверждает предмет, не прерывая маршрута | Medium tracking, короткий естественный glance/ладонь прижимает чехол через сумку; один action chain | Никакой демонстрации телефона/карты и мастерской; рука не отпускает руль опасно. Резкий cut только если cue даёт новую фазу движения |
| `LR-S03-01` / 00:56–01:02 candidate | Цель становится точным record shop, не случайным входом | Неподвижный storefront master: знак, полки sleeves за витриной, отдельная дверь. Герой входит в кадр только после установления фасада | Sister Ray at night = exposure/window only; Rough Trade = signage/window relation, без бренда. Внешний вид самостоятельный; используемые cover plates подтверждены по shop cover research |
| `LR-S03-02` / 01:02–01:08 candidate | Он оставляет свой fixed gear у входа и освобождает руки | Side medium статично, герой мягко прислоняет байк к найденной устойчивой стене в стороне от стекла/двери | Сначала выполнить чистый location blocking sketch. Только один райдер/bike; проверить контакт рамы и стены; не генерировать замок/стойку |
| `LR-S03-03` / 01:08–01:14 candidate | Герой входит с плоской нейтральной переноской, DJ узнаёт его | Короткий over-shoulder к владельцу; затем reverse single на героя; новая внутренняя ось отмечена master до крупного плана | Две отдельные identity anchors; не смешивать лицо/костюм. Ни радио, ни передача DJ booth, ни публичная толпа |
| `LR-S03-04` / 01:19–01:25 candidate | Он просит самому поставить пластинку | Тесный side two-shot через край прилавка, пластинка остаётся в нейтральной защитной оболочке; короткий insert ладони героя | Один и тот же обеими сторонами turntable остаётся клиентским listening deck; реальное место деки по layout ref. Смысл читается без диалога |
| `LR-S04-01` / 01:38.731–01:45 candidate | Начинается личное прослушивание, герой ждёт личного ответа | Неподвижный профильный двухплан, достаточно глубины для обеих голов и деки; не вращать камеру вокруг людей | Phonica = эргономика, Capsule = только осторожный cueing-mechanics ref; hero vinyl без иллюстрированного sleeve, чистая канавка/игла, не царапает |
| `LR-S04-02` / 01:45–01:54.707 candidate | DJ после личного прослушивания приглашает героя вместе идти на его назначенный последний клубный выход | Отдельный vinyl/needle insert и реакция слушающего DJ; затем без слов он возвращает пластинку в защитный sleeve, берёт магазинные ключи и направляется к выходу, ожидая героя | Решение видно через обращение с записью и движение к двери, не через поясняющий flyer; не передавать booth здесь. По аудио ручное lyric spotting требуется; не подписывать музыкальный спад как абсолютное затишье |
| `LR-S05-01` / 01:54.707–01:59.188 candidate | Магазин закрывается; монтажный эллипсис до клуба | Последнее действие у магазина и уход героев из пространства; жёсткая смена места на музыкальном возврате, без непрерывной поездки/адресной географии | M.O.T. не выбран; storefront и клубная дверь не должны смешиваться; CUE-029 сверить в NLE |
| `LR-S06-01` / от 01:59.188 candidate | Начинается уступленный слот героя; клуб уже занят людьми | Occupied composition: герой начинает публичный выход; старый DJ уступает позицию и уходит, но не отыгрывает свой уступленный сет | Не использовать пустой plate как кадр, не изображать старого DJ работающим до героя. Реальный venue layout ещё не locked |
| `LR-S06-02` / примерно 02:02–02:11 candidate | Герой начинает с принесённого dubplate и переводит внимание на людей | Действие на оборудовании — только в пределах проверенной геометрии; затем отдельный взгляд/реакция, без каталожной детали пульта | Master непрерывен как закадровый звук; needle drop не объявляется стартом файла. Действие руки, platter и controls сверить по физическому reference |
| `LR-S06-03` / примерно 02:11–02:22 candidate | Герой замечает разные реакции и продолжает вести сет после ухода DJ | Eyeline к отдельным слушателям/малой группе и обратно к герою, который остаётся за работой | Не строить одобрение через одинаковые улыбки/кивки; выбранная площадка задаёт ось и реальную траекторию ухода |
| `LR-S07-01` / примерно 02:22–02:29.954 candidate | Разные движения складываются в живое сообщество | Средний план небольшой группы в нескольких глубинных слоях; не синхронная массовка | Не назначать пролет/slider до venue check; каждый человек получает отдельную фазу и амплитуду |
| `LR-S07-02` / 02:29.954–02:36.761 candidate | Герой остаётся за работой, старого DJ уже нет; вечер продолжается | Финальный асимметричный план связывает героя и самостоятельно движущихся людей, без визуального возврата к наставнику | Точный кадр/цвет/выход и конечный frame проверить после storyboard; длительность мастера закрыть в NLE без обрезки исходника |

Описанные интервалы после 00:10 и в клубе — **крупные candidate windows, не точные out points**. Быстрые 0.4–1.5 s inserts могут быть вырезаны из длинного source с handles в NLE. Для кадра действия — кадрировать по фазе движения, масштабу, screen vector и аудио attack; не ставить hard cut на каждый хай-хэт.

## Замечания о production readiness

1. Storyboard нужно собрать через QwenDirector по этим anchors, с отдельными image jobs и refs на каждый смысл/масштаб; job выше — первый кадр для квалификации профиля, не разрешение штамповать весь пакет тем же workflow.
2. Для каждой сцены после storyboard lock нужна final shot bible: отдельные stable IDs, 24fps in/out, source handles, action endpoints, camera start/end, focus plane/DoF reason, exposure, axis, cut type, trigger evidence/confidence, QC and fallback. Этот предварительный список ещё не EDL.
3. H3 production: один доминирующий physical action chain на 5–8 s generated source; timeline trims обычно 0.4–4 s по конкретному движению. Каждую смену крупности/оси готовить отдельным job. Crowd — отдельные малые группы; не рассчитывать на массовую multi-person consistency.
4. Старые QD scene prompts/jobs, `10`–`19`, отвергнутые ControlNet A/B и старый `17-production-shot-map-v1` не являются источником текущих actions. Они сохраняются только в provenance; не отбирать их в EDL без нового пользовательского выбора.
5. Конечный клип не готов: нет storyboard output, новых H3 scene takes, полного shot review, согласованного location layout, финального EDL/рендера. После каждого реального шага записать hashes/AssetVersion IDs, QC и rejected takes.
