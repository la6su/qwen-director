// smoke_gate_operator_required.mjs — регрессия будущего fail-closed контракта
// operator-required для admin gate-поверхности (claim-gate, intake-gate, drain-snapshot).
//
// На текущем коде (HEAD fa8e624) этот тест ДОЛЖЕН упасть: GET /v1/admin/claim-gate,
// GET /v1/admin/intake-gate и GET /v1/admin/drain-snapshot вернут 200 (или другой
// статус), а не 503 {code:'GATE_OPERATOR_UNCONFIGURED'}.
//
// Будущий контракт: при отсутствии QWEN_GATE_OPERATOR_DATABASE_URL все admin gate-
// маршруты возвращают 503 GATE_OPERATOR_UNCONFIGURED без доступа к gate-данным.
//
// Preconditions (fail-fast до любых изменений):
//   - singleton director_claim_gate id=1 paused=false;
//   - singleton director_intake_gate id=1 paused=false;
//   - director_claim_gate_events пуст;
//   - director_intake_gate_events пуст.
//
// Запуск:
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_gate_operator_required.mjs

import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не конфликтует
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Синтетические значения секретов — до import app (app читает env при импорте).
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const API_TOKEN = `gate-operator-smoke-${randomUUID()}`;
const GATE_TOKEN = `gate-operator-admin-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;

// Ключевое условие: QWEN_GATE_OPERATOR_DATABASE_URL должен быть удалён.
// На текущем коде эта переменная не используется — тест упадёт честно.
delete process.env.QWEN_GATE_OPERATOR_DATABASE_URL;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// Синтетические UUID для POST-запросов (воспроизводимые литералы).
const REQ_PAUSE_CLAIM   = '11111111-1111-4111-8111-111111111101';
const REQ_PAUSE_INTAKE  = '22222222-2222-4222-8222-222222222202';

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readClaimGate() {
  return (await pool.query('select id, paused from public.director_claim_gate order by id')).rows;
}
async function readIntakeGate() {
  return (await pool.query('select id, paused from public.director_intake_gate order by id')).rows;
}
async function readClaimEvents() {
  return (await pool.query(
    'select id, paused, actor from public.director_claim_gate_events order by created_at, id',
  )).rows;
}
async function readIntakeEvents() {
  return (await pool.query(
    'select id, paused, actor from public.director_intake_gate_events order by created_at, id',
  )).rows;
}

// Секреты никогда не должны появляться в теле ответа.
function assertNoSecrets(response, label) {
  const text = response.body ?? '';
  assert.ok(!text.includes(API_TOKEN), `${label}: QWEN_API_TOKEN leaked into response body`);
  assert.ok(!text.includes(GATE_TOKEN), `${label}: QWEN_CLAIM_GATE_TOKEN leaked into response body`);
}

// ── Preconditions: обе singleton-строки существуют paused=false, журналы пусты ──
{
  const claimGate = await readClaimGate();
  if (claimGate.length !== 1 || claimGate[0].id !== 1 || claimGate[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_claim_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(claimGate)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await pool.end();
    process.exit(1);
  }

  const intakeGate = await readIntakeGate();
  if (intakeGate.length !== 1 || intakeGate[0].id !== 1 || intakeGate[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_intake_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(intakeGate)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await pool.end();
    process.exit(1);
  }

  const claimEvents = await readClaimEvents();
  if (claimEvents.length !== 0) {
    console.error(
      'FAIL_FAST: director_claim_gate_events не пуст — тестовая БД уже использовалась.\n' +
      `  events=${claimEvents.length}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }

  const intakeEvents = await readIntakeEvents();
  if (intakeEvents.length !== 0) {
    console.error(
      'FAIL_FAST: director_intake_gate_events не пуст — тестовая БД уже использовалась.\n' +
      `  events=${intakeEvents.length}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }

  console.log('PRECONDITIONS_OK: director_claim_gate id=1 paused=false, director_intake_gate id=1 paused=false, оба журнала пусты.');
}

// ── Основная проверка: все admin gate-маршруты -> 503 GATE_OPERATOR_UNCONFIGURED ──
const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

try {
  // === GET /v1/admin/claim-gate ===
  {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/claim-gate', headers: { ...authHeaders, ...gateHeaders } });
    assertNoSecrets(res, 'GET claim-gate');
    record('GET /v1/admin/claim-gate -> 503 GATE_OPERATOR_UNCONFIGURED',
      res.statusCode === 503 && res.json().code === 'GATE_OPERATOR_UNCONFIGURED',
      `statusCode=${res.statusCode}, code=${res.json()?.code ?? '(none)'}`);
    assert.equal(res.statusCode, 503, `GET /v1/admin/claim-gate must be 503 (got ${res.statusCode})`);
    assert.equal(res.json().code, 'GATE_OPERATOR_UNCONFIGURED',
      `GET /v1/admin/claim-gate code must be GATE_OPERATOR_UNCONFIGURED (got ${res.json()?.code})`);
  }

  // === POST /v1/admin/claim-gate ===
  {
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/claim-gate',
      payload: { paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE_CLAIM },
      headers: { ...authHeaders, ...gateHeaders },
    });
    assertNoSecrets(res, 'POST claim-gate');
    record('POST /v1/admin/claim-gate -> 503 GATE_OPERATOR_UNCONFIGURED',
      res.statusCode === 503 && res.json().code === 'GATE_OPERATOR_UNCONFIGURED',
      `statusCode=${res.statusCode}, code=${res.json()?.code ?? '(none)'}`);
    assert.equal(res.statusCode, 503, `POST /v1/admin/claim-gate must be 503 (got ${res.statusCode})`);
    assert.equal(res.json().code, 'GATE_OPERATOR_UNCONFIGURED',
      `POST /v1/admin/claim-gate code must be GATE_OPERATOR_UNCONFIGURED (got ${res.json()?.code})`);
  }

  // === GET /v1/admin/intake-gate ===
  {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/intake-gate', headers: { ...authHeaders, ...gateHeaders } });
    assertNoSecrets(res, 'GET intake-gate');
    record('GET /v1/admin/intake-gate -> 503 GATE_OPERATOR_UNCONFIGURED',
      res.statusCode === 503 && res.json().code === 'GATE_OPERATOR_UNCONFIGURED',
      `statusCode=${res.statusCode}, code=${res.json()?.code ?? '(none)'}`);
    assert.equal(res.statusCode, 503, `GET /v1/admin/intake-gate must be 503 (got ${res.statusCode})`);
    assert.equal(res.json().code, 'GATE_OPERATOR_UNCONFIGURED',
      `GET /v1/admin/intake-gate code must be GATE_OPERATOR_UNCONFIGURED (got ${res.json()?.code})`);
  }

  // === POST /v1/admin/intake-gate ===
  {
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/intake-gate',
      payload: { paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE_INTAKE },
      headers: { ...authHeaders, ...gateHeaders },
    });
    assertNoSecrets(res, 'POST intake-gate');
    record('POST /v1/admin/intake-gate -> 503 GATE_OPERATOR_UNCONFIGURED',
      res.statusCode === 503 && res.json().code === 'GATE_OPERATOR_UNCONFIGURED',
      `statusCode=${res.statusCode}, code=${res.json()?.code ?? '(none)'}`);
    assert.equal(res.statusCode, 503, `POST /v1/admin/intake-gate must be 503 (got ${res.statusCode})`);
    assert.equal(res.json().code, 'GATE_OPERATOR_UNCONFIGURED',
      `POST /v1/admin/intake-gate code must be GATE_OPERATOR_UNCONFIGURED (got ${res.json()?.code})`);
  }

  // === GET /v1/admin/drain-snapshot ===
  {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/drain-snapshot', headers: { ...authHeaders, ...gateHeaders } });
    assertNoSecrets(res, 'GET drain-snapshot');
    record('GET /v1/admin/drain-snapshot -> 503 GATE_OPERATOR_UNCONFIGURED',
      res.statusCode === 503 && res.json().code === 'GATE_OPERATOR_UNCONFIGURED',
      `statusCode=${res.statusCode}, code=${res.json()?.code ?? '(none)'}`);
    assert.equal(res.statusCode, 503, `GET /v1/admin/drain-snapshot must be 503 (got ${res.statusCode})`);
    assert.equal(res.json().code, 'GATE_OPERATOR_UNCONFIGURED',
      `GET /v1/admin/drain-snapshot code must be GATE_OPERATOR_UNCONFIGURED (got ${res.json()?.code})`);
  }

  // === После всех запросов: обе строки gate по-прежнему paused=false, журналы пусты ===
  {
    const claimGate = await readClaimGate();
    const intakeGate = await readIntakeGate();
    const claimEvents = await readClaimEvents();
    const intakeEvents = await readIntakeEvents();

    record('post-check: both gate rows paused=false, both event logs empty',
      claimGate.length === 1 && claimGate[0].paused === false &&
      intakeGate.length === 1 && intakeGate[0].paused === false &&
      claimEvents.length === 0 && intakeEvents.length === 0,
      `claimGate.paused=${claimGate[0]?.paused}, intakeGate.paused=${intakeGate[0]?.paused}, ` +
      `claimEvents=${claimEvents.length}, intakeEvents=${intakeEvents.length}`);

    assert.equal(claimGate[0]?.paused, false, 'director_claim_gate must stay paused=false after refused requests');
    assert.equal(intakeGate[0]?.paused, false, 'director_intake_gate must stay paused=false after refused requests');
    assert.equal(claimEvents.length, 0, 'no events may be created by refused claim-gate requests');
    assert.equal(intakeEvents.length, 0, 'no events may be created by refused intake-gate requests');
  }

} finally {
  await pool.end();
  await app.close();
  // Тестовые записи НЕ удаляются — никаких DELETE / TRUNCATE / DROP.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.error(`FAILED_CHECKS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  }
}