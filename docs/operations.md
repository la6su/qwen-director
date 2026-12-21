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

`QWEN_GATE_OPERATOR_DATABASE_URL` — отдельное подключение оператора к той
же PostgreSQL с независимыми ролями (`QWEN_GATE_OWNER_ROLE`,
`QWEN_GATE_RUNTIME_ROLE`, `QWEN_GATE_OPERATOR_ROLE`) и проверками перед
записью. Без явной конфигурации gate-маршруты закрываются (fail-closed).

Маршруты требуют штатной авторизации API. Авторизация API действует,
если настроен `QWEN_API_TOKEN`. `QWEN_CLAIM_GATE_TOKEN` обязателен для
этих маршрутов. Секрет передаётся в заголовке `x-qwen-gate-token` и не
логируется.

- GET и POST `/v1/admin/intake-gate` — состояние, пауза и снятие паузы
  приёма новых задач (вставки jobs и approvals, переходы очереди).
- GET и POST `/v1/admin/claim-gate` — пауза выдачи новых попыток.
- GET `/v1/admin/drain-snapshot` — read-only снимок состояния на момент
  запроса, без вердикта.
- GET `/v1/admin/unknown-attempts` — постраничный список попыток
  в состоянии unknown.

Паузы устанавливаются раздельно, POST-запросом к каждому маршруту.
Каждый POST на intake-gate и claim-gate обязательно требует три поля.

- `paused` — boolean, true для паузы и false для возобновления.
- `actor` — непустая метка до 128 символов, это не удостоверение личности.
- `requestId` — UUID.

Одна операция — один UUID. Повтор неизменённого запроса с прежним UUID
не применяет операцию заново, а возвращает текущее состояние.
Паузы независимы и не останавливают ранее выданные попытки.

Порядок при обслуживании.

1. Раздельно остановите приём новых задач и выдачу новых попыток.
2. Дождитесь активных попыток, паузы их не прерывают.
3. Разберите попытки в состоянии unknown по `externalRunId`.
4. Независимо проверьте очередь и исполнение на самом ComfyUI.
   Снимок БД на момент остановки не доказывает остановку внешнего backend.

Без `externalRunId` сверяйте внешние факты вручную. Слепой повтор запрещён.
Решение — через POST `/v1/attempts/:attemptId/reconcile`.

Гейт claim и гейт приёма независимы: claim-гейт останавливает выдачу новых
попыток (проверка на INSERT в attempts), intake-гейт — приём новой работы
(INSERT в jobs/approvals и постановку в очередь). Раньше выданные попытки
(leased/running) не прерываются: гейт проверяется только на INSERT, а
heartbeat/fail/commit/reconcile идут по старому пути.

Переключение гейтов защищено разделением ролей: миграция
`031_gate_security_definer.sql` переводит триггерные функции в
SECURITY DEFINER с фиксированным `search_path=pg_catalog, pg_temp` и
закрывает их прямой вызов; владельцем gate-объектов служит отдельная
NOLOGIN-роль, а у рантайм-роли нет прав на gate-объекты — менять состояние
гейта напрямую она не может. Роль не создаётся миграцией: подготовка
описана ниже.

## Подготовка ролей БД для gate

Миграция 031 изменяет только атрибуты gate-функций внутри своей БД и не
создаёт кластерные роли. Роли PostgreSQL общекластерные, поэтому их
создание и передачу владения выполняют явно: для рабочей БД — эта
процедура (без автоматических скриптов), для изолированной тестовой БД
`*_test` — `scripts/gate-roles-setup.mjs` (тестовый фикстур-инструмент;
он детерминированно пересобирает гранты и не применим к рабочей БД;
гарды окружения/хоста скрипта — `npm run smoke:gate-roles-setup-guards`).

Порядок: backup → миграции (`npm run db:migrate`) → подготовка ролей →
проверка аттестации. До завершения подготовки административные gate-
операции API закрыты fail-closed (аттестация не проходит); рантайм-путь
продолжает работать.

Шаги процедуры НЕ атомарны: миграции применяются по одной транзакции
на миграцию, подготовка ролей состоит из раздельных операций — единой
транзакции на весь порядок нет. При неуспехе на любом шаге остановитесь
и разберите текущее состояние вручную; не продолжайте процедуру
автоматически.

Окно между миграцией 031 и передачей владения: функции гейта уже
SECURITY DEFINER, но владельцем остаётся роль, применившая миграции —
в рабочей установке это обычно суперпользователь (например, postgres).
В этом окне триггеры выполняются от имени этой роли, то есть с её
привилегиями (для суперпользователя — без ограничений). Состояние БД в
это окно НЕ считать безопасным: безопасность достигается только после
передачи владения NOLOGIN-роли (шаг 3) и проверки (шаг 5: запросы шага
1 и аттестация API). Окно закрывайте немедленно — подготовка ролей
сразу после миграций; preflight его не закрывает (информационный).

Имена ролей — выбор развёртывания; ниже используется
`qd_gate_owner` / `qd_runtime` / `qd_operator`.

Кто выполняет процедуру (требования PostgreSQL к CREATE ROLE и
ALTER ... OWNER TO):

- шаг 2 (CREATE ROLE): суперпользователь либо роль с атрибутом
  CREATEROLE (в PostgreSQL 16+ CREATEROLE достаточно для создания
  ролей без атрибутов суперпользователя);
- шаг 3 (ALTER ... OWNER TO): владение перемещаемыми объектами само по
  себе права передать владение не даёт. Исполнитель — либо
  суперпользователь (суперпользователь меняет владение любого объекта и
  другими условиями не связан), либо одновременно выполняются три
  условия:
  * исполнитель — владелец объекта: ALTER TABLE/ALTER FUNCTION
    доступен только владельцу (иначе 42501 «must be owner of ...»);
  * исполнитель — член целевой роли `qd_gate_owner`: должна
    выполняться SET ROLE в `qd_gate_owner` (иначе 42501 «must be able
    to SET ROLE»); членство выдаётся явно:
    `grant qd_gate_owner to <исполнитель>;`;
  * у самой целевой роли `qd_gate_owner` есть право CREATE на схеме,
    содержащей объект (`public`) — иначе 42501 «permission denied for
    schema public». Начиная с PostgreSQL 15 CREATE на схеме public не
    выдаётся PUBLIC автоматически, поэтому новому `qd_gate_owner` его
    нужно выдать явно перед шагом 3:
    `grant create on schema public to qd_gate_owner;`.

Права при передаче OWNER (учитывать обязательно): `ALTER ... OWNER TO`
не переносит ACL-гранты (явные гранты другим ролям остаются как были) и
НЕ даёт новому владельцу прав на саму схему: владение объектами внутри
схемы не влечёт USAGE/CREATE на схему. Для gate это критично:
DEFINER-функции миграции 031 выполняют запросы к `public.*`-объектам от
имени владельца, поэтому новому `qd_gate_owner` нужен USAGE на схему
`public` — иначе каждая вставка под гейтом падает 42501 «permission
denied for schema public» (проверено на изолированной PostgreSQL 18.6:
владелец DEFINER-функции, владеющий таблицей в схеме, без USAGE на
схему получает 42501). Полагаться на дефолтный USAGE PUBLIC нельзя: в
закрытых/закалённых конфигурациях USAGE у PUBLIC отзывается. USAGE
выдаётся владельцу явно на шаге 4 — даже когда USAGE у PUBLIC отозван.

### 1. Проверка текущего состояния (только чтение)

```sql
select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolreplication, rolbypassrls
  from pg_roles
 where rolname in ('qd_gate_owner', 'qd_runtime', 'qd_operator');

select c.relname, pg_get_userbyid(c.relowner) as owner
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relname in ('director_claim_gate', 'director_intake_gate',
                     'director_claim_gate_events', 'director_intake_gate_events');

select p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner)
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('director_claim_gate_check', 'director_intake_gate_check');
```

Правила:

- если NOLOGIN-роль-владелец уже существует — у неё не должно быть
  опасных флагов (`rolcanlogin/rolsuper/rolcreatedb/rolcreaterole/
  rolreplication/rolbypassrls`); при опасных флагах остановитесь и
  разберитесь вручную — флаги автоматически не меняются;
- если у `qd_runtime`/`qd_operator` уже есть права, выходящие за матрицу
  шага 4, подготовка их автоматически не отзывает: конфликт обнаружит
  аттестация API — до его разрешения административные gate-операции
  закрыты fail-closed; `npm run gate:roles-preflight` (только чтение) —
  информационный: табличные права он не проверяет, fail-closed-вердикта
  не даёт, его вывод требует ручного разбора; отзыв — явное решение
  оператора после проверки последствий;
- внешних ключей НА gate-таблицы быть не должно (проверка:
  `select conname, conrelid::regclass from pg_constraint where contype='f'
  and confrelid in ('public.director_claim_gate'::regclass,
  'public.director_intake_gate'::regclass,
  'public.director_claim_gate_events'::regclass,
  'public.director_intake_gate_events'::regclass);` — ожидается 0 строк).

### 2. Создание ролей (только отсутствующих)

```sql
create role qd_gate_owner with nologin nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls noinherit;
create role qd_runtime with login nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password '<секрет>';
create role qd_operator with login nosuperuser nocreatedb nocreaterole
  noreplication nobypassrls password '<секрет>';
```

Пароль задаётся только при создании роли; смена пароля существующей
роли — отдельная явная операция. Существующие роли с опасными флагами
не изменяются — сначала ручной разбор.

### 3. Передача владения gate-объектами

```sql
alter table public.director_claim_gate owner to qd_gate_owner;
alter table public.director_intake_gate owner to qd_gate_owner;
alter table public.director_claim_gate_events owner to qd_gate_owner;
alter table public.director_intake_gate_events owner to qd_gate_owner;
alter function public.director_claim_gate_check() owner to qd_gate_owner;
alter function public.director_intake_gate_check() owner to qd_gate_owner;
```

Индексы переходят вместе с таблицами; триггеры ссылаются на функции по
OID и не затрагиваются; тела функций не меняются (хэши prosrc для
аттестации остаются валидными).

Внимание: сама передача владения не создаёт у `qd_gate_owner` USAGE на
схему — без явного гранта шага 4 DEFINER-функции гейта падают с 42501
на каждой вставке: владельцу недостаточно владения таблицами/функциями,
USAGE на схему `public` требуется (проверено на PostgreSQL 18.6).

### 4. Гранты (матрица наименьших привилегий)

```sql
-- gate owner: только USAGE на схему public (не CREATE): DEFINER-функции
-- 031 выполняются от имени владельца и квалифицируют объекты как
-- public.*; владение таблицами/функциями прав на схему не даёт.
-- Выдаётся явно ВСЕГДА, даже когда USAGE у PUBLIC отозван: полагаться
-- на дефолтный USAGE PUBLIC нельзя — проверено на PostgreSQL 18.6:
-- владелец DEFINER-функции, владеющий таблицей в схеме, без USAGE на
-- схему получает 42501 на каждой вставке.
grant usage on schema public to qd_gate_owner;

-- runtime: рабочие таблицы API; НОЛЬ прав на gate-объекты и schema_migrations
grant usage on schema public to qd_runtime;
grant select, insert, update on table
  approvals, asset_versions, attempt_assets, attempt_manifests, attempts,
  director_agent_sessions, job_selected_outputs, jobs, nodes, project_assets,
  projects, scenes, shot_import_batches, shot_reference_assets, shots,
  workflow_profile_revisions, workflow_profiles
to qd_runtime;

-- operator: ровно контракт аттестации
grant usage on schema public to qd_operator;
grant select on table director_claim_gate, director_intake_gate to qd_operator;
grant update (paused) on table director_claim_gate, director_intake_gate
  to qd_operator;
grant select, insert on table director_claim_gate_events,
  director_intake_gate_events to qd_operator;
grant select on table jobs, attempts to qd_operator;
```

Гранты аддитивны: существующие гранты других ролей не затрагиваются.
Рантайм не получает ни одного права на gate-таблицы, журналы и
`schema_migrations` (даже точечный UPDATE(gate.paused) позволил бы
менять состояние гейта в обход API).

### 5. Проверка

- запросы шага 1: `prosecdef=t`, `proconfig` ровно
  `{search_path=pg_catalog, pg_temp}`, владелец — `qd_gate_owner`;
  владельцы четырёх gate-таблиц — `qd_gate_owner`;
- у роли-владельца есть USAGE на схему public (явный грант шага 4):
  `select has_schema_privilege('qd_gate_owner', 'public', 'USAGE');` —
  `t`; без этого USAGE DEFINER-функции гейта падают с 42501 на вставках
  (проверено на PostgreSQL 18.6); регрессия закрытой схемы (PUBLIC
  USAGE отозван; отдельные новые `*_test` БД в тестовом контейнере,
  настоящие `smoke:receipt-drain` и `smoke:gate-role-separation`):
  `npm run smoke:gate-owner-schema-usage`;
- нулевые права рантайма на gate-объекты, например:
  `select has_table_privilege('qd_runtime', 'public.director_claim_gate',
  'SELECT');` — `f`;
- `npm run gate:roles-preflight` (только чтение; требует
  `QWEN_GATE_PREFLIGHT_DATABASE_URL` и имена ролей) — состояние
  миграций, объектов, флагов и включений. Информационный: exit-код 0
  означает лишь завершение проверок, а не подтверждение готовности;
  вывод требует ручного разбора; гарантию fail-closed даёт аттестация
  API, а не preflight;
- полная аттестация (`assertTriggerShape`, `assertRoleSeparation`,
  `assertRuntimeCannotBypass`, `assertOperatorPrivileges`) — на
  изолированной `*_test`-копии: `npm run smoke:gate-role-separation`
  (трое изолированных ролей; рабочую БД не модифицирует).

Ограничения разделения: суперпользовательский bypass (DISABLE TRIGGER,
прямые DDL/ALTER OWNER) не предотвращается и не проверяется; откат
миграции 031 не предусмотрен (конвенция: только вперёд).

## Безопасное обновление

Порядок обновления API/worker при живой очереди и генерации:

1. Зафиксировать точный проверенный commit и зависимости API и worker,
   состав изменённых и неотслеживаемых файлов на каждом хосте. Не
   заменять рабочие копии и не выполнять pull/reset поверх локальных
   изменений. Процесс, запущенный из директории репозитория, может
   загрузить другую версию при рестарте — совпадение HEAD и
   фактически работающего кода подтверждать отдельно.
2. Определить все экземпляры API и worker, балансировщики и producers.
   Проверить актуальное состояние очереди, активных attempts,
   uploads/commits и внешних задач; отдельно разобрать
   unknown/reconciling. Один пустой снимок не исключает новое задание
   через мгновение.
3. Остановить поступление новых заданий и выдачу новых попыток через
   admin-gate (POST `intake-gate` и `claim-gate` с `paused=true`),
   дождаться завершения активных попыток и повторно проверить
   отсутствие новых claims. Незавершённые или неизвестные попытки не
   считать завершёнными из-за тайм-аута. Остановку/изменение сервисов
   и внешнего доступа выполнять только по отдельному подтверждению.
4. Обновить все экземпляры API до одной проверенной версии, затем все
   workers. Новый API создаёт задания с обязательной capability
   `receiptPersistenceVersion=1`, поэтому без заранее проверенной паузы
   producers старые и новые версии нельзя считать безопасно
   раскатанными. Проверить, что старые workers не получают новые
   защищённые задания; старые задания без требования остаются на
   прежнем протоколе и не получают гарантию сохранения ID задним
   числом.
5. Учитывать, что graceful stop worker-а не является глобальным
   барьером: `WorkerLoop.stop()` дожидается конца текущей итерации, но
   в это время claim может быть выдан, а executor уже запущен.
   `TimeoutStopUSec` супервизора (например, 90s у systemd-юнита) может
   оставить worker-а работать после того, как менеджер счёл его
   остановленным.
6. Откат бинарников/версий не доказывает остановку внешнего backend:
   откат не отменяет внешний запуск. Повторный submit после
   неподтверждённого исхода запрещён — сверка по `externalRunId`
   (см. «Неизвестный исход и сверка» в `docs/workflow-adapter-contract.md`).
7. После проверок снять паузы (POST с `paused=false`) и повторно
   сверить `GET /v1/admin/drain-snapshot`.

Проверенные свойства протокола (изолированная PostgreSQL + mock
backend): после потери подтверждения настоящий worker повторяет только
запись ID и проверяет lease перед опросом; если receipt вернул 404 и
unknown дошёл до нового API — попытка переходит в unknown, задание в
reconciling, точный ID сохраняется. Тест двойного отказа выполняет
глобальную `reconcileExpired` и требует полностью пустой изолированной
тестовой БД без параллельных producers.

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
