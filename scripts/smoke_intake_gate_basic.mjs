// smoke_intake_gate_basic.mjs — минимальный интеграционный тест транзакционного
// барьера поступления (public.director_intake_gate) НА изолированной test БД.
//
// НЕ production-прогон и НЕ проверка production:
//   - таблица public.director_intake_gate и BEFORE INSERT triggers на public.jobs /
//     public.approvals создаются ТОЛЬКО миграцией 029 (координатор применяет её до
//     запуска); тест сам ничего не создаёт в public-схеме;
//   - контракт: singleton gate id=1 paused=false; при paused=true прямые INSERT в
//     jobs и approvals отвергаются SQLSTATE QD003;
//   - никаких DELETE / TRUNCATE / DROP: все фикстуры (project/scene/shot/jobs/
//     approvals) СОХРАНЯЮТСЯ после прогона для аудита координатора.
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из process.env.DATABASE_URL; docker inspect не используется;
//   - миграция 029 применена, public.director_intake_gate содержит ровно id=1 paused=false,
//     public.jobs и public.approvals пусты.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node scripts/smoke_intake_gate_basic.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-intake-gate-basic-${randomUUID()}`;

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readGate() {
  return (await pool.query('select id, paused from public.director_intake_gate order by id')).rows;
}
async function readCounts() {
  const r = await pool.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.approvals) as approvals',
  );
  return r.rows[0];
}

// ── Precondition: миграция 029 применена; gate singleton paused=false; jobs/approvals пусты ──
{
  const applied = await pool.query(
    "select 1 from schema_migrations where version like '029%'",
  );
  if (!applied.rowCount) {
    console.error(
      'FAIL_FAST: миграция 029 (intake gate) не применена к test DB.\n' +
      '  Координатор должен применить миграцию до запуска этого скрипта.',
    );
    await pool.end();
    process.exit(1);
  }

  const gate = await readGate();
  if (gate.length !== 1 || gate[0].id !== 1 || gate[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_intake_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(gate)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await pool.end();
    process.exit(1);
  }

  const counts = await readCounts();
  if (counts.jobs !== 0 || counts.approvals !== 0) {
    console.error(
      'FAIL_FAST: public.jobs или public.approvals не пусты — тестовая БД уже использовалась.\n' +
      `  jobs=${counts.jobs}, approvals=${counts.approvals}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
}

console.log(`PRECONDITIONS_OK: миграция 029 применена, gate singleton id=1 paused=false, jobs/approvals пусты (runTag=${runTag})`);

try {
  // === Фикстуры: синтетический project/scene/shot + job #1 (структура как в smoke_claim_gate_api.mjs) ===
  const [projectId, sceneId, shotId, jobId1] = Array.from({ length: 4 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, `${runTag}-intake`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'intake-gate']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  // Синтетический queued job #1 (не comfyui -> без comfy-inventory проверок).
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobId1, shotId, randomUUID(), randomUUID()],
  );

  {
    const counts = await readCounts();
    assert.equal(counts.jobs, 1, 'exactly one job must exist after fixture insert');
    assert.equal(counts.approvals, 0, 'no approvals must exist after fixture insert');
    console.log('FIXTURES_OK: project/scene/shot + job #1 созданы; jobs=1, approvals=0');
  }

  // === Пауза gate (прямой UPDATE — моделирование оператора) ===
  await pool.query('update public.director_intake_gate set paused=true where id=1');
  {
    const gate = await readGate();
    assert.equal(gate.length, 1, 'gate must have exactly one row after operator update');
    assert.equal(gate[0].paused, true, 'gate must be paused=true after operator update');
    console.log('PAUSE_OK: director_intake_gate.paused=true');
  }

  // === При paused=true прямой INSERT job #2 должен вернуть SQLSTATE QD003 ===
  {
    const jobId2 = randomUUID();
    let sqlState = null;
    try {
      await pool.query(
        "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
        [jobId2, shotId, randomUUID(), randomUUID()],
      );
    } catch (e) {
      sqlState = e.code;
    }
    assert.equal(sqlState, 'QD003', `insert of job #2 while paused must raise QD003 (got ${sqlState})`);
    console.log('PASS [paused: insert job #2 rejected with QD003]');
  }

  // === При paused=true вставка approval для job #1 тоже должна вернуть QD003 ===
  {
    let sqlState = null;
    try {
      await pool.query(
        'insert into approvals(id,job_id,plan_hash,approved_by,retry_budget) values($1,$2,$3,$4,$5)',
        [randomUUID(), jobId1, 'p', 'smoke-operator', 0],
      );
    } catch (e) {
      sqlState = e.code;
    }
    assert.equal(sqlState, 'QD003', `insert of approval while paused must raise QD003 (got ${sqlState})`);
    console.log('PASS [paused: insert approval rejected with QD003]');
  }

  // === Проверка: jobs=1, approvals=0 (rejected inserts не оставили записей) ===
  {
    const counts = await readCounts();
    assert.equal(counts.jobs, 1, `jobs must remain 1 after rejected inserts (got ${counts.jobs})`);
    assert.equal(counts.approvals, 0, `approvals must remain 0 after rejected insert (got ${counts.approvals})`);
    console.log('PASS [paused state preserved: jobs=1, approvals=0]');
  }

  // === Снятие паузы ===
  await pool.query('update public.director_intake_gate set paused=false where id=1');
  {
    const gate = await readGate();
    assert.equal(gate.length, 1, 'gate must have exactly one row after unpause');
    assert.equal(gate[0].paused, false, 'gate must be paused=false after unpause');
    console.log('UNPAUSE_OK: director_intake_gate.paused=false');
  }

  // === После unpause: job #2 и approval для job #1 создаются успешно ===
  const jobId2 = randomUUID();
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobId2, shotId, randomUUID(), randomUUID()],
  );
  console.log('PASS [unpaused: insert job #2 succeeded]');

  await pool.query(
    'insert into approvals(id,job_id,plan_hash,approved_by,retry_budget) values($1,$2,$3,$4,$5)',
    [randomUUID(), jobId1, 'p', 'smoke-operator', 0],
  );
  console.log('PASS [unpaused: insert approval for job #1 succeeded]');

  // === Финальная проверка: jobs=2, approvals=1 ===
  {
    const counts = await readCounts();
    assert.equal(counts.jobs, 2, `jobs must be 2 after unpause inserts (got ${counts.jobs})`);
    assert.equal(counts.approvals, 1, `approvals must be 1 after unpause insert (got ${counts.approvals})`);
    console.log('PASS [final state: jobs=2, approvals=1]');
  }

} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  console.log(`\nNOTE: gate и фикстуры созданы только миграцией 029 и этим скриптом; production-код не изменён;`);
  console.log(`      все synthetic записи сохранены для аудита координатора.`);
  console.log(`runTag (preserved for audit): ${runTag}`);
}