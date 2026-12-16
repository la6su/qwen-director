-- 029: приёмный гейт (intake gate) — глобальная ПАУЗА приёма НОВОЙ работы.
-- Singleton-строка public.director_intake_gate(id=1) решает, разрешены ли новые insert в
-- public.jobs и public.approvals и постановка jobs в очередь ('queued').
--
-- Семантика:
--   * paused=false — существующий путь приёма работает без изменений;
--   * BEFORE INSERT trigger на public.jobs и public.approvals берёт RowShareLock строки
--     gate (SELECT ... FOR SHARE) и отклоняет вставку с SQLSTATE 'QD003'
--     (стабильное сообщение INTAKE_GATE_PAUSED), если paused IS DISTINCT FROM false,
--     либо 'QD004' (INTAKE_GATE_MISSING), если строка отсутствует — fail-closed;
--   * BEFORE UPDATE OF state trigger на public.jobs срабатывает только когда
--     NEW.state='queued' и OLD.state IS DISTINCT FROM NEW.state (реальная постановка
--     в очередь; повторный update того же состояния не проверяется);
--   * RowShareLock строки gate держится до конца транзакции, поэтому короткая
--     операторская транзакция UPDATE public.director_intake_gate SET paused=... WHERE id=1
--     дожидается идущих accept-транзакций и не берёт никаких блокировок jobs/approvals:
--     gate не трогает их строки;
--   * отмена, heartbeat, fail, завершение и прочие переходы state НЕ проверяются:
--     гейт стоит только на новых insert jobs/approvals и переходе в 'queued';
--     уже принятая работа доводится по старому пути.
--
-- Однократность и безопасность повторного применения:
--   * миграция применяется runner'ом ровно один раз (schema_migrations);
--   * никаких DROP / CREATE OR REPLACE / IF EXISTS / ON CONFLICT — существующие
--     объекты не удаляются и не переопределяются; при любом конфликте имён
--     (таблицы, функция, триггеры) PostgreSQL возвращает ошибку, транзакция
--     мигратора откатывается целиком, и повторный запуск миграции невозможен;
--   * public.director_intake_gate и public.director_intake_gate_check квалифицируются
--     явно внутри функции и CREATE TRIGGER: подмена search_path не может направить
--     гейт на другой объект.
--
-- Ограничения:
--   * нет API-авторизации и отдельного переключателя — запись gate только через
--     транзакционный UPDATE строки под блокировкой;
--   * суперпользовательский bypass (NOCOUNTVERIFY/ALTER ... DISABLE TRIGGER,
--     прямые DDL) триггером не предотвращается и не проверяется;
--   * миграция сама по себе ничего не переключает: создаётся ровно одна строка
--     id=1 paused=false.

create table public.director_intake_gate (
  id integer primary key default 1 check (id = 1),
  paused boolean not null default false
);

insert into public.director_intake_gate(id, paused) values (1, false);

-- Fail-closed проверка: строка должна существовать и paused должен быть ровно false.
-- Разделение SQLSTATE:
--   * QD004 INTAKE_GATE_MISSING — строка отсутствует (системная неисправность);
--   * QD003 INTAKE_GATE_PAUSED — строка есть, но paused IS DISTINCT FROM false.
create function public.director_intake_gate_check() returns trigger
language plpgsql as $$
declare
  v_paused boolean;
begin
  select paused into v_paused from public.director_intake_gate where id = 1 for share;
  if not found then
    raise exception 'INTAKE_GATE_MISSING: intake gate row is missing; new job/approval inserts and queue transitions are rejected (fail closed)'
      using errcode = 'QD004';
  end if;
  if v_paused is distinct from false then
    raise exception 'INTAKE_GATE_PAUSED: intake gate row is paused; new job/approval inserts and queue transitions are rejected (fail closed)'
      using errcode = 'QD003';
  end if;
  return new;
end;
$$;

-- Проверка на INSERT jobs и approvals: единая точка входа новой работы.
create trigger director_intake_gate_jobs_before_insert
  before insert on public.jobs
  for each row execute function public.director_intake_gate_check();

create trigger director_intake_gate_approvals_before_insert
  before insert on public.approvals
  for each row execute function public.director_intake_gate_check();

-- Проверка на фактическую постановку в очередь: только NEW.state='queued'
-- и OLD.state IS DISTINCT FROM NEW.state; прочие переходы state не затрагиваются.
create trigger director_intake_gate_jobs_before_queue_update
  before update of state on public.jobs
  for each row when (new.state = 'queued' and old.state is distinct from new.state)
  execute function public.director_intake_gate_check();

-- 029: журнал событий переключения intake gate (director_intake_gate_events).
--
-- Назначение:
--   * фиксация фактов коротких авторизованных переключений gate (paused=true/false)
--     с метаданными инициатора — для аудита и отладки, а не для управления;
--   * таблица append-only по смыслу: никаких обновлений/удалений существующих строк
--     в рамках этой миграции; новые события добавляются отдельными INSERT.
--
-- Ограничения actor:
--   * actor — лишь переданная метка (текстовое имя/идентификатор), а не криптографическое
--     удостоверение личности; проверка подлинности и авторизации выполняется вне БД;
--   * actor НЕ защищает от пользователей с достаточными правами: суперпользователь или
--     владелец таблицы может изменить/удалить записи журнала напрямую.
create table public.director_intake_gate_events (
  id uuid primary key default gen_random_uuid(),
  paused boolean not null,
  actor text not null check (char_length(btrim(actor)) between 1 and 128),
  created_at timestamptz not null default now()
);

-- Индекс для быстрого просмотра последних событий (не unique, не блокирует вставки).
create index director_intake_gate_events_created_at_idx on public.director_intake_gate_events(created_at desc);