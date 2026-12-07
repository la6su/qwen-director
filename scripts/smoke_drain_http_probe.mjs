// smoke_drain_http_probe.mjs — лабораторный интеграционный тест НАСТОЯЩЕГО Fastify-приложения
// (apps/api/src/index.ts, маршрут POST /v1/worker/claim) против PostgreSQL через app.inject.
//
// Это НЕ production-механизм и НЕ production-реализация:
//   - gate + функция живут только в новой уникальной схеме этой тестовой БД;
//   - experimental BEFORE INSERT trigger создаётся на НАСТОЯЩУЮ public.attempts
//     (никаких CREATE TABLE attempts, никаких search_path override / shadow tables);
//   - НЕ проверяет настоящие старые версии API / producers / внешнюю генерацию / авторизацию drain;
//   - данные, схема и trigger СОХРАНЯЮТСЯ после прогона (без DROP/TRUNCATE/DELETE).
//
// Ограничения прогона (fail-fast, ничего не менять при повторе):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL (координатор задаёт его сам),
//     сторонние контейнеры/docker inspect не используются; DATABASE URL не ищется;
//   - precondition ДО любых изменений: SELECT count(*) в public.jobs и public.attempts —
//     если ЛЮБОЙ счётчик не ноль, fail-fast; чужие записи не трогаются;
//   - precondition по trigger: если триггер с выбранным именем уже существует (в БД или на
//     public.attempts), fail-fast; никаких DROP / CREATE OR REPLACE / IF NOT EXISTS;
//   - каждая фикстура, схема и trigger СОЗДАЮТСЯ и СОХРАНЯЮТСЯ (без DROP/TRUNCATE/DELETE);
//     тестовая БД одноразовая — повторный запуск обязан fail-fast на precondition;
//   - statement_timeout на собственном клиенте; собственное соединение закрыто.
//
// Запуск (координатором, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_drain_http_probe.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
// Синтетический токен: preHandler проверяет его без реальных секретов.
const TEST_TOKEN = `drain-http-probe-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;
// Подавляем Fastify request-логи, чтобы вывод теста оставался читаемым.
process.env.QWEN_LOG_LEVEL = 'silent';

// Настоящее приложение импортируется из production-кода (не копия маршрута).
const { app } = await import('../apps/api/src/index.ts');

const STATEMENT_TIMEOUT_MS = 5000;

const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// ── admin client (единственный источник подключения — QWEN_TEST_DATABASE_URL) ──
const admin = new pg.Client({ connectionString: process.env.QWEN_TEST_DATABASE_URL });
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

// ── Precondition 1: ПОЛНОЕ отсутствие записей в НАСТОЯЩИХ public.jobs/public.attempts ─
{
  const { rows } = await admin.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts',
  );
  const { jobs, attempts } = rows[0];
  if (jobs !== 0 || attempts !== 0) {
    console.error(
      'FAIL_FAST: precondition нарушена — в test DB уже есть записи.\n' +
      `  public.jobs=${jobs}, public.attempts=${attempts}. Тестовая БД должна быть полностью пустой и одноразовой.\n` +
      '  Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Precondition 2: отсутствие тестового триггера с выбранным именем (нигде в БД, ─
// ─ особенно на public.attempts). Если есть — fail-fast; никаких DROP/REPLACE. ──────
const SCHEMA = `drain_http_probe_${randomUUID().replaceAll('-', '')}`;
const TRIGGER_NAME = 'trg_drain_http_gate_barrier';
{
  const { rows } = await admin.query(
    `select event_object_table, count(*)::int as n from information_schema.triggers
      where trigger_name = $1 group by event_object_table`,
    [TRIGGER_NAME],
  );
  if (rows.length > 0) {
    console.error(
      'FAIL_FAST: триггер с выбранным именем уже существует — тестовая БД не одноразовая.\n' +
      `  trigger='${TRIGGER_NAME}' найден на таблицах: ${rows.map((r) => `${r.event_object_table}(x${r.n})`).join(', ')}.\n` +
      '  Никаких DROP/CREATE OR REPLACE: повторный запуск обязан fail-fast.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Новая уникальная схема: только gate + функция (никаких CREATE TABLE attempts) ──
const GATE_TABLE = `${SCHEMA}.gate`;
const FUNCTION_NAME = `${SCHEMA}.fn_drain_http_gate_barrier_check`;

await admin.query(`CREATE SCHEMA ${SCHEMA}`);
await admin.query(`
  CREATE TABLE ${GATE_TABLE} (
    id     text PRIMARY KEY,
    paused boolean NOT NULL DEFAULT false
  )`);

// Test-only BEFORE INSERT trigger-функция: один SELECT paused INTO variable FROM gate FOR SHARE;
// fail-closed при отсутствии строки ИЛИ paused != false. Живёт только в этой схеме test DB.
await admin.query(`
  CREATE FUNCTION ${FUNCTION_NAME}() RETURNS trigger
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_paused boolean;
  BEGIN
    SELECT paused INTO v_paused FROM ${GATE_TABLE} WHERE id = 'main' FOR SHARE;
    IF NOT FOUND OR v_paused IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'DRAIN_BARRIER_ACTIVE: gate missing or paused, claim rejected (fail closed)'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $fn$`);

// Trigger — на НАСТОЯЩУЮ public.attempts (не CREATE TABLE attempts, не search_path override).
await admin.query(`
  CREATE TRIGGER ${TRIGGER_NAME}
  BEFORE INSERT ON public.attempts
  FOR EACH ROW EXECUTE FUNCTION ${FUNCTION_NAME}()`);

// gate-строка: существует, paused=TRUE — drain активен, claim обязан быть отклонён.
await admin.query(`INSERT INTO ${GATE_TABLE} (id, paused) VALUES ('main', true)`);

console.log(`SCHEMA_READY: ${SCHEMA} (gate + function), trigger '${TRIGGER_NAME}' на НАСТОЯЩЕЙ public.attempts — всё сохраняется после прогона`);

// ── Synthetic fixtures в НАСТОЯЩИХ public-таблицах (уникальные UUID) ─────────────
const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
await admin.query('insert into public.projects(id,name) values($1,$2)', [projectId, `drain-http-probe-${SCHEMA}`]);
await admin.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
await admin.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
// online node с ПУСТЫМИ capabilities (как в существующих smoke: '{}' → compatible для req '{}').
await admin.query("insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, `drain-node-${SCHEMA}`]);
// Один synthetic текстовый job: adapter llama.cpp (не comfyui → без comfy-inventory проверок), queued.
await admin.query(
  "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
  [jobId, shotId, randomUUID(), randomUUID()],
);

const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };
const claim = (payload) => app.inject({ method: 'POST', url: '/v1/worker/claim', payload, headers: authHeaders });

// ── Сценарий 1: paused gate → HTTP claim отклонён; job остаётся queued, attempts 0 ─
{
  const response = await claim({ nodeId });
  // НЕ предполагаем заранее конкретный код (возможная несовместимость старого worker —
  // цель диагностики): фиксируем ФАКТИЧЕСКИЙ статус и тело, требуем только status >= 400.
  const status = response.statusCode;
  console.log(`ACTUAL_PAUSED_CLAIM: status=${status}, body=${response.body}`);

  const jobState = (await admin.query('select state from public.jobs where id=$1', [jobId])).rows[0]?.state;
  const attemptCount = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [jobId])).rows[0].n;

  record('1: paused gate claim rejected (status>=400, not 2xx), job queued, attempts 0',
    status >= 400 && jobState === 'queued' && attemptCount === 0,
    `status=${status}, body="${response.body.slice(0, 300)}", job.state=${jobState}, attempts_for_job=${attemptCount}`);
}

// ── Сценарий 2: снять paused только у своей gate → тот же HTTP claim даёт 200 и ровно одну attempt leased ─
{
  await admin.query(`UPDATE ${GATE_TABLE} SET paused = false WHERE id = 'main'`);
  const response = await claim({ nodeId });
  const status = response.statusCode;
  console.log(`ACTUAL_UNPAUSED_CLAIM: status=${status}, body=${response.body}`);

  const jobState = (await admin.query('select state from public.jobs where id=$1', [jobId])).rows[0]?.state;
  const attempts = (await admin.query('select id,state,node_id,fencing_token from public.attempts where job_id=$1', [jobId])).rows;

  let bodyJobId = null;
  try { bodyJobId = response.json()?.jobId ?? null; } catch { /* не-JSON тело — зафиксируем как FAIL */ }

  record('2: unpause own gate → same HTTP claim returns 200, exactly one attempt leased',
    status === 200 && jobState === 'leased' && attempts.length === 1 && attempts[0].state === 'leased' && bodyJobId === jobId,
    `status=${status}, body="${response.body.slice(0, 300)}", job.state=${jobState}, public.attempts=[${attempts.map((a) => `${a.id.slice(0, 8)}:${a.state}`).join(', ')}], body.jobId=${bodyJobId}`);
}

// ── Итог: собственное соединение закрыто; схемы/данные/trigger НЕ очищаются ─────
await admin.end();
await app.close(); // onClose hook закрывает внутренний пул приложения (attempts.close())

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log(`NOTE: это test-only DB trigger на НАСТОЯЩЕЙ public.attempts (gate+функция в схеме ${SCHEMA} test DB); схема, данные и trigger сохранены.`);
  console.log('      НЕ production-механизм: не покрывает настоящие старые версии API, producers, внешнюю генерацию, авторизацию drain.');
  console.log('      НЕ останавливает активные задачи; нет миграции.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}

finish();