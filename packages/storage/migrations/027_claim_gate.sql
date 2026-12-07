-- 027: глобальная ПАУЗА ВЫДАЧИ attempt (claim gate).
-- Singleton-строка public.director_claim_gate(id=1) решает, разрешены ли НОВЫЕ insert в public.attempts.
--
-- Семантика:
--   * paused=false — существующий путь claim работает без изменений;
--   * BEFORE INSERT trigger на public.attempts берёт RowShareLock строки gate
--     (SELECT ... FOR SHARE) и отклоняет вставку с SQLSTATE 'QD001'
--     (стабильное сообщение CLAIM_GATE_PAUSED), если строка отсутствует
--     или paused IS DISTINCT FROM false — fail-closed;
--   * переключение gate выполняется только короткой транзакцией
--     UPDATE public.director_claim_gate SET paused=... WHERE id=1: RowShareLock уже
--     идущих claim-транзакций дожидается, а после COMMIT новые insert attempts
--     отвергаются. Gate не ждёт node/job/attempt и не трогает их строки;
--   * уже выданные попытки (leased/running) НЕ останавливаются: gate проверяется
--     только на INSERT, heartbeat/fail/commit/reconcile идут по старому пути;
--   * producers (insert jobs) не блокируются: гейт стоит только на attempts.
--
-- Однократность и безопасность повторного применения:
--   * миграция применяется runner'ом ровно один раз (schema_migrations);
--   * никаких DROP / CREATE OR REPLACE / IF EXISTS / ON CONFLICT — существующие
--     объекты не удаляются и не переопределяются; при любом конфликте имён
--     (таблица, функция, триггер) PostgreSQL возвращает ошибку, транзакция
--     мигратора откатывается целиком, и повторный запуск миграции невозможен;
--   * public.director_claim_gate и public.director_claim_gate_check квалифицируются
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

create table public.director_claim_gate (
  id integer primary key default 1 check (id = 1),
  paused boolean not null default false
);

insert into public.director_claim_gate(id, paused) values (1, false);

-- Fail-closed проверка: строка должна существовать и paused должен быть ровно false.
-- Разделение SQLSTATE:
--   * QD002 CLAIM_GATE_MISSING — строка отсутствует (системная неисправность);
--   * QD001 CLAIM_GATE_PAUSED — строка есть, но paused IS DISTINCT FROM false.
create function public.director_claim_gate_check() returns trigger
language plpgsql as $$
declare
  v_paused boolean;
begin
  select paused into v_paused from public.director_claim_gate where id = 1 for share;
  if not found then
    raise exception 'CLAIM_GATE_MISSING: claim gate row is missing; new attempt inserts are rejected (fail closed)'
      using errcode = 'QD002';
  end if;
  if v_paused is distinct from false then
    raise exception 'CLAIM_GATE_PAUSED: claim gate row is paused; new attempt inserts are rejected (fail closed)'
      using errcode = 'QD001';
  end if;
  return new;
end;
$$;

-- Единственная точка проверки — INSERT в public.attempts (claim и старый direct write path).
create trigger director_claim_gate_before_insert
  before insert on public.attempts
  for each row execute function public.director_claim_gate_check();