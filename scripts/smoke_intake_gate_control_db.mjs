// smoke_intake_gate_control_db.mjs — интеграционный тест НАСТОЯЩИХ методов
// PgAttemptRepository.getIntakeGate() / setIntakeGate() (миграция 029) против
// одноразовой loopback *_test БД.
//
// НЕ production-прогон и НЕ проверка production:
//   - таблицы director_intake_gate и director_intake_gate_events создаются ТОЛЬКО
//     миграцией 029 (файл применяется координатором до запуска); тест сам ничего
//     не создаёт в public-схеме;
//   - реальный repository импортируется из production-кода, без shadow tables
//     и без search_path override;
//   - НЕ проверяет HTTP API / авторизацию / producers / активные задачи: setIntakeGate
//     — один из программных путей записи gate (есть также прямой доступ к БД), гейт
//     блокирует только НОВЫЕ insert в public.jobs и public.approvals и постановку jobs
//     в очередь 'queued' (миграция 029) и не трогает jobs/approvals/node/attempt;
//   - суперпользовательский bypass (DISABLE TRIGGER, NOCOUNTVERIFY, прямые DDL)
//     не проверяется;
//   - все созданные записи СОХРАНЯЮТСЯ после прогона: никаких DROP / DELETE /
//     TRUNCATE; gate и журнал событий остаются в финальном состоянии.
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect не используется;
//   - миграция 029_intake_gate.sql применена (schema_migrations + singleton
//     public.director_intake_gate id=1 paused=false + пустой
//     public.director_intake_gate_events); повторный запуск на непустом журнале
//     fail-fast.
//
// Три URL: QWEN_TEST_DATABASE_URL (runtime), QWEN_TEST_ADMIN_DATABASE_URL (admin),
//          QWEN_GATE_OPERATOR_DATABASE_URL (operator). Запрещено логировать эти URL.
//
// Запуск (координатором, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_intake_gate_control_db.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';

// Вызов requireGateTestRoles() ДО любых соединений и import repository — валидирует три URL
const { adminUrl, operatorUrl } = requireGateTestRoles();

import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Реальный repository из production-кода (не копия методов, search_path не трогаем).
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');

const STATEMENT_TIMEOUT_MS = 5000;
const MIGRATION_VERSIONS = ['029_intake_gate.sql'];

function newClient(label) {
  const c = new pg.Client({ connectionString: adminUrl });
  c.label = label;
  return c;
}

const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// ── admin client (единственный источник подключения — QWEN_TEST_DATABASE_URL) ──
const admin = newClient('intake-gate-control-admin');
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

try {

  // ── Precondition 1: миграция 029 применена (schema_migrations) ────────────────
  for (const version of MIGRATION_VERSIONS) {
    const applied = await admin.query('select 1 from schema_migrations where version=$1', [version]);
    if (!applied.rowCount) {
      console.error(
        `FAIL_FAST: миграция ${version} не применена к test DB.\n` +
        '  Координатор должен применить миграцию до запуска этого скрипта.',
      );
      await admin.end();
      process.exit(1);
    }
  }

  // ── Precondition 2: gate singleton paused=false и журнал событий пуст ─────────
  {
    const gate = await admin.query('select id, paused from public.director_intake_gate order by id');
    if (gate.rowCount !== 1 || gate.rows[0].id !== 1 || gate.rows[0].paused !== false) {
      console.error(
        'FAIL_FAST: director_intake_gate не в ожидаемом singleton-состоянии.\n' +
        `  rows=${JSON.stringify(gate.rows)} (ожидается ровно одна строка id=1 paused=false).`,
      );
      await admin.end();
      process.exit(1);
    }
    const events = await admin.query('select count(*)::int as n from public.director_intake_gate_events');
    if (events.rows[0].n !== 0) {
      console.error(
        'FAIL_FAST: public.director_intake_gate_events не пуст — тестовая БД уже использовалась.\n' +
        `  events=${events.rows[0].n}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
      );
      await admin.end();
      process.exit(1);
    }
  }

  console.log(`PRECONDITIONS_OK: миграции ${MIGRATION_VERSIONS.join(', ')} применены, gate singleton paused=false, журнал событий пуст`);

  // ── Реальный repository на собственном пуле; search_path НЕ переопределяется ──
  const repoPool = new pg.Pool({
    connectionString: process.env.QWEN_TEST_DATABASE_URL,
    options: '-c application_name=intake-gate-control',
  });
  const operatorPool = new pg.Pool({
    connectionString: operatorUrl,
    options: '-c application_name=intake-gate-control-operator',
  });
  const repo = new PgAttemptRepository(repoPool, operatorPool);

  // Чтение состояния из НАСТОЯЩИХ public-таблиц (единственный источник истины).
  async function readGate() {
    const r = await admin.query('select id, paused from public.director_intake_gate order by id');
    return r.rows;
  }
  async function readEvents() {
    const r = await admin.query(
      'select id, paused, actor, created_at from public.director_intake_gate_events order by created_at, id',
    );
    return r.rows;
  }

  // Синтетические UUID — фиксированные литералы, воспроизводимые и уникальные.
  const REQ_PAUSE = '11111111-1111-4111-8111-111111111101'; // первый pause=true
  const REQ_UNPAUSE = '22222222-2222-4222-8222-222222222202'; // unpause=false
  const REQ_CONCURRENT = '33333333-3333-4333-8333-333333333303'; // concurrent pair

  // ── Сценарий 1: getIntakeGate() — default paused=false ───────────────────────
  {
    const gate = await repo.getIntakeGate();
    record('1: getIntakeGate() default paused=false',
      gate.paused === false,
      `getIntakeGate() -> paused=${gate.paused} (public.director_intake_gate id=1 paused=false)`);
  }

  // ── Сценарий 2: setIntakeGate(pause=true) — ровно 1 event, gate paused=true ──
  {
    const res = await repo.setIntakeGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
    const gateRows = await readGate();
    const events = await readEvents();
    record('2: setIntakeGate(pause=true) creates exactly one event, gate paused=true',
      res.paused === true && res.replayed === false && res.requestId === REQ_PAUSE &&
        gateRows.length === 1 && gateRows[0].id === 1 && gateRows[0].paused === true &&
        events.length === 1 && events[0].id === REQ_PAUSE && events[0].paused === true && events[0].actor === 'smoke-operator',
      `result=${JSON.stringify(res)}, public.director_intake_gate=[${gateRows.map((g) => `${g.id}:${g.paused}`).join(',')}], events=[${events.map((e) => `${e.id.slice(0, 8)}:paused=${e.paused}:actor=${e.actor}`).join(', ')}]`);
  }

  // ── Сценарий 3: повтор того же requestId — replayed=true, без новых событий ───
  {
    const res = await repo.setIntakeGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
    const gateRows = await readGate();
    const events = await readEvents();
    record('3: repeat same requestId replayed=true, no new events',
      res.paused === true && res.replayed === true && res.requestId === REQ_PAUSE &&
        gateRows.length === 1 && gateRows[0].paused === true && events.length === 1,
      `result=${JSON.stringify(res)}, gate paused=${gateRows[0]?.paused}, events count=${events.length} (unchanged)`);
  }

  // ── Сценарий 4: тот же requestId с иным содержимым — IDEMPOTENCY_CONFLICT ─────
  //    Gate и журнал НЕ меняются.
  {
    let conflict = null;
    try { await repo.setIntakeGate({ paused: false, actor: 'smoke-operator', requestId: REQ_PAUSE }); } catch (e) { conflict = e; }
    const gateRows = await readGate();
    const events = await readEvents();
    record('4: same requestId with different content -> IDEMPOTENCY_CONFLICT, gate/events unchanged',
      conflict?.message === 'IDEMPOTENCY_CONFLICT' &&
        gateRows.length === 1 && gateRows[0].paused === true && events.length === 1 && events[0].id === REQ_PAUSE,
      conflict ? `error="${conflict.message}" (expected IDEMPOTENCY_CONFLICT), gate paused=${gateRows[0]?.paused}, events count=${events.length}` : 'NO_ERROR (unexpected — conflict not raised)',
    );
  }

  // ── Сценарий 5: новый unpause request — gate paused=false, второй event ───────
  {
    const res = await repo.setIntakeGate({ paused: false, actor: 'smoke-operator-2', requestId: REQ_UNPAUSE });
    const gateRows = await readGate();
    const events = await readEvents();
    record('5: new unpause request -> gate paused=false, second event appended',
      res.paused === false && res.replayed === false && res.requestId === REQ_UNPAUSE &&
        gateRows.length === 1 && gateRows[0].paused === false &&
        events.length === 2 && events[1].id === REQ_UNPAUSE && events[1].paused === false && events[1].actor === 'smoke-operator-2',
      `result=${JSON.stringify(res)}, gate paused=${gateRows[0]?.paused}, events=[${events.map((e) => `${e.id.slice(0, 8)}:paused=${e.paused}`).join(', ')}]`);
  }

  // ── Сценарий 6: запоздалый replay первого (pause) запроса — gate НЕ возвращается
  //    в true; replay возвращает ТЕКУЩЕЕ состояние (false), новых событий нет. ────
  {
    const res = await repo.setIntakeGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
    const gateRows = await readGate();
    const events = await readEvents();
    record('6: late replay of first pause request does NOT flip gate back to true',
      res.paused === false && res.replayed === true && res.requestId === REQ_PAUSE &&
        gateRows.length === 1 && gateRows[0].paused === false && events.length === 2,
      `result=${JSON.stringify(res)} (current state false, replayed=true), gate paused=${gateRows[0]?.paused}, events count=${events.length} (unchanged)`);
  }

  // ── Сценарий 7: invalid inputs — INVALID_INTAKE_GATE_REQUEST, gate/events не меняются ─
  {
    const before = { gate: await readGate(), events: await readEvents() };
    const badInputs = [
      ['paused not boolean', { paused: 'true', actor: 'smoke-operator', requestId: randomUUID() }],
      ['actor empty', { paused: true, actor: '', requestId: randomUUID() }],
      ['actor whitespace-only', { paused: true, actor: '   ', requestId: randomUUID() }],
      ['actor too long (>128)', { paused: true, actor: 'a'.repeat(129), requestId: randomUUID() }],
      ['requestId not UUID', { paused: true, actor: 'smoke-operator', requestId: 'not-a-uuid' }],
      ['requestId wrong format', { paused: true, actor: 'smoke-operator', requestId: '11111111-1111-1111-1111-11111111111X' }],
      ['input null', null],
    ];
    const outcomes = [];
    for (const [label, input] of badInputs) {
      let err = null;
      try { await repo.setIntakeGate(input); } catch (e) { err = e; }
      outcomes.push({ label, message: err?.message ?? 'NO_ERROR' });
    }
    const after = { gate: await readGate(), events: await readEvents() };
    const allRejected = outcomes.every((o) => o.message === 'INVALID_INTAKE_GATE_REQUEST');
    record('7: invalid inputs -> INVALID_INTAKE_GATE_REQUEST, gate/events unchanged',
      allRejected && JSON.stringify(before) === JSON.stringify(after),
      `outcomes=[${outcomes.map((o) => `${o.label}:${o.message}`).join(', ')}], gate paused=${after.gate[0]?.paused}, events count=${after.events.length} (unchanged)`);
  }

  // ── Сценарий 8: два concurrent вызова с одним НОВЫМ requestId — один event, ───
  //    ровно один replayed=true. Оба результата описывают одно и то же состояние. ─
  {
    const [a, b] = await Promise.allSettled([
      repo.setIntakeGate({ paused: true, actor: 'smoke-concurrent', requestId: REQ_CONCURRENT }),
      repo.setIntakeGate({ paused: true, actor: 'smoke-concurrent', requestId: REQ_CONCURRENT }),
    ]);
    const gateRows = await readGate();
    const events = await readEvents();
    const values = [a, b].map((r) => (r.status === 'fulfilled' ? r.value : { error: String(r.reason?.message ?? r.reason) }));
    const okCount = values.filter((v) => !v.error).length;
    const replayCount = values.filter((v) => v.replayed === true).length;
    record('8: two concurrent calls with one new requestId -> one event, exactly one replay',
      okCount === 2 && replayCount === 1 &&
        values.every((v) => v.paused === true && v.requestId === REQ_CONCURRENT) &&
        gateRows.length === 1 && gateRows[0].paused === true &&
        events.length === 3 && events.filter((e) => e.id === REQ_CONCURRENT).length === 1,
      `results=[${values.map((v) => JSON.stringify(v)).join(', ')}], gate paused=${gateRows[0]?.paused}, events count=${events.length}, events for REQ_CONCURRENT=${events.filter((e) => e.id === REQ_CONCURRENT).length}`);
  }

  // ── Итог: собственные соединения закрыты; данные и gate НЕ очищаются ─────────
  await repo.close(); // закрывает оба пула (runtime + operator)
  await admin.end();
  finish();

} catch (err) {
  // Любая ошибка во время сценариев — ненулевой exit; данные не трогаем.
  console.error('UNEXPECTED_ERROR:', err?.message ?? String(err));
  if (err?.stack) console.error(err.stack);
  await admin.end().catch(() => {});
  process.exit(1);
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: intake gate — миграция 029 (public.director_intake_gate + director_intake_gate_events +');
  console.log('      BEFORE INSERT triggers на public.jobs и public.approvals, BEFORE UPDATE OF state trigger');
  console.log('      на public.jobs для перехода в queued); setIntakeGate — один из программных путей записи');
  console.log('      (есть также прямой доступ к БД); гейт блокирует новые записи jobs/approvals и НЕ останавливает');
  console.log('      активные задачи; нет API-авторизации; суперпользовательский bypass не проверяется; миграция');
  console.log('      НЕ применена к production; все тестовые записи сохранены.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}