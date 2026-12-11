-- 028: журнал событий переключения claim gate (director_claim_gate_events).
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
--
-- Безопасность повторного применения:
--   * никаких DROP / CREATE OR REPLACE / IF EXISTS / ON CONFLICT — существующие объекты
--     не удаляются и не переопределяются; при конфликте имён PostgreSQL вернёт ошибку,
--     транзакция мигратора откатится целиком, повторный запуск невозможен.

create table public.director_claim_gate_events (
  id uuid primary key default gen_random_uuid(),
  paused boolean not null,
  actor text not null check (char_length(btrim(actor)) between 1 and 128),
  created_at timestamptz not null default now()
);

-- Индекс для быстрого просмотра последних событий (не unique, не блокирует вставки).
create index director_claim_gate_events_created_at_idx on public.director_claim_gate_events(created_at desc);