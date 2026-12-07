/**
 * smoke_unknown_exact_id_probe.mjs — диагностика потери точного backend ID при markUnknown.
 *
 * Контекст: PgAttemptRepository.markUnknown(attemptId, fencingToken, error, externalRunId?)
 * сохраняет backend ID в error_detail, но перед записью применяет .trim() (строка 164).
 * Колонка attempts.external_run_id при этом НЕ пишется — она остаётся null.
 *
 * Цель: воспроизвести ситуацию, когда backend возвращает ID с ведущими/конечными пробелами
 * ('  synthetic-backend-id  '), вызвать markUnknown без предварительно записанного external_run_id,
 * прочитать attempt и проверить:
 *   - сохраняется ли исходный ID побайтово (в error_detail);
 *   - можно ли достоверно восстановить его без догадок;
 *   - если нет — явно зафиксировать воспроизведённую потерю.
 *
 * Только диагностика, production код не менять. Тестовые записи НЕ удаляются.
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_unknown_exact_id_probe.mjs
 */

import './lib/test-database.mjs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
const repo = new PgAttemptRepository(pool);

const runTag = `smoke-unknown-exact-id-probe-${randomUUID()}`;
const EXACT_BACKEND_ID = '  synthetic-backend-id  '; // ровно два пробела по краям

// Seed: project/scene/shot/node/job с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'unknown-exact-id-probe']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, tag]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [jobId, shotId, randomUUID(), randomUUID()]);
  const attempt = await repo.claim(jobId, nodeId, 60);
  return { projectId, sceneId, shotId, jobId, nodeId, attempt };
}

async function readAttempt(attemptId) {
  const row = (await pool.query(
    'select state,error_detail,error_at,external_run_id,heartbeat_seq from attempts where id=$1',
    [attemptId],
  )).rows[0];
  if (!row) throw new Error(`attempt row must exist for ${attemptId}`);
  return row;
}

async function readJob(jobId) {
  const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
  if (!row) throw new Error(`job row must exist for ${jobId}`);
  return row;
}

try {
  console.log('=== smoke_unknown_exact_id_probe: диагностика потери точного backend ID ===');
  console.log(`runTag: ${runTag}`);
  console.log(`exactBackendId (побайтово): "${EXACT_BACKEND_ID}"`);
  console.log(`длина: ${EXACT_BACKEND_ID.length}, leading spaces: ${EXACT_BACKEND_ID.length - EXACT_BACKEND_ID.trimStart().length}, trailing spaces: ${EXACT_BACKEND_ID.length - EXACT_BACKEND_ID.trimEnd().length}`);

  // Seed и claim
  const scenario = await seedScenario(runTag);
  console.log(`\nseeded: jobId=${scenario.jobId}, attemptId=${scenario.attempt.id}`);

  const beforeMark = await readAttempt(scenario.attempt.id);
  console.log(`before markUnknown:`);
  console.log(`  state: ${beforeMark.state}`);
  console.log(`  external_run_id: ${JSON.stringify(beforeMark.external_run_id)}`);
  console.log(`  error_detail: ${JSON.stringify(beforeMark.error_detail)}`);

  // Вызов markUnknown с точным backend ID (с пробелами по краям), без предварительно записанного external_run_id
  const errorMessage = 'synthetic submit outcome unknown';
  const marked = await repo.markUnknown(scenario.attempt.id, Number(scenario.attempt.fencingToken), errorMessage, EXACT_BACKEND_ID);
  console.log(`\nmarkUnknown result:`, JSON.stringify(marked));

  // Читаем attempt после markUnknown
  const afterMark = await readAttempt(scenario.attempt.id);
  const jobRow = await readJob(scenario.jobId);
  console.log(`\nafter markUnknown:`);
  console.log(`  attempt.state: ${afterMark.state}`);
  console.log(`  attempt.external_run_id: ${JSON.stringify(afterMark.external_run_id)}`);
  console.log(`  attempt.error_detail: ${JSON.stringify(afterMark.error_detail)}`);
  console.log(`  job.state: ${jobRow.state}`);

  // Анализ: сохраняется ли исходный ID побайтово?
  const errorDetail = String(afterMark.error_detail ?? '');
  const expectedPattern = `externalRunId=${EXACT_BACKEND_ID.trim()}`; // markUnknown применяет .trim()
  const actualPatternMatch = errorDetail.includes(`externalRunId=`);

  console.log(`\n=== АНАЛИЗ ===`);
  console.log(`1. Колонка external_run_id: ${JSON.stringify(afterMark.external_run_id)}`);
  console.log(`   Ожидание: null (markUnknown не пишет в эту колонку)`);
  console.log(`   Факт: ${afterMark.external_run_id === null ? 'null ✓' : `${JSON.stringify(afterMark.external_run_id)} ✗`}`);

  console.log(`\n2. error_detail содержит externalRunId=...:`);
  console.log(`   Ожидание: да, но с trimmed ID (markUnknown строка 164 применяет .trim())`);
  console.log(`   Факт: ${actualPatternMatch ? 'да' : 'нет ✗'}`);

  if (actualPatternMatch) {
    const extracted = errorDetail.match(/externalRunId=(.+)$/)?.[1] ?? '';
    console.log(`   Извлечённый ID из error_detail: "${extracted}"`);
    console.log(`   Исходный ID: "${EXACT_BACKEND_ID}"`);
    console.log(`   Точное совпадение побайтово: ${extracted === EXACT_BACKEND_ID ? 'да ✓' : 'нет ✗'}`);
    console.log(`   Совпадение с trimmed-вариантом: ${extracted === EXACT_BACKEND_ID.trim() ? 'да ✓' : 'нет ✗'}`);
  }

  // Можно ли достоверно восстановить исходный ID без догадок?
  const canRecoverExact = afterMark.external_run_id === EXACT_BACKEND_ID;
  const canRecoverTrimmed = actualPatternMatch && errorDetail.match(/externalRunId=(.+)$/)?.[1] === EXACT_BACKEND_ID.trim();

  console.log(`\n3. Восстановление точного ID:`);
  console.log(`   Из external_run_id: ${canRecoverExact ? 'да ✓' : 'нет ✗ (колонка null или не совпадает)'}`);
  console.log(`   Из error_detail (побайтово): ${canRecoverExact ? 'да ✓' : 'нет ✗'}`);
  console.log(`   Из error_detail (trimmed): ${canRecoverTrimmed ? 'да, но это НЕ исходный ID — потеря пробелов ✗' : 'нет ✗'}`);

  // Итоговый вердикт
  const lossReproduced = !canRecoverExact;
  console.log(`\n=== ВЕРДИКТ ===`);
  if (lossReproduced) {
    console.log(`ПОТЕРЯ ВОСПРОИЗВЕДЕНА: точный backend ID '${EXACT_BACKEND_ID}' не сохраняется побайтово.`);
    console.log(`Причина: markUnknown применяет .trim() перед записью в error_detail (pg-repository.ts:164).`);
    console.log(`Колонка external_run_id остаётся null — резервного хранилища нет.`);
    console.log(`Достоверное восстановление исходного ID невозможно без догадок о количестве пробелов.`);
  } else {
    console.log(`ПОТЕРИ НЕТ: точный backend ID сохранён побайтово и может быть восстановлен.`);
  }

  // Структурированный результат для координатора
  const structuredResult = {
    runTag,
    ids: { jobId: scenario.jobId, attemptId: scenario.attempt.id },
    exactBackendId: EXACT_BACKEND_ID,
    beforeMark: {
      state: beforeMark.state,
      external_run_id: beforeMark.external_run_id,
      error_detail: beforeMark.error_detail,
    },
    afterMark: {
      state: afterMark.state,
      external_run_id: afterMark.external_run_id,
      error_detail: afterMark.error_detail,
    },
    jobState: jobRow.state,
    analysis: {
      externalRunIdColumnNull: afterMark.external_run_id === null,
      errorDetailContainsExternalRunId: actualPatternMatch,
      extractedFromErrorDetail: actualPatternMatch ? errorDetail.match(/externalRunId=(.+)$/)?.[1] : null,
      exactMatchPreserved: canRecoverExact,
      trimmedMatchOnly: canRecoverTrimmed && !canRecoverExact,
    },
    verdict: {
      lossReproduced,
      reason: lossReproduced ? 'markUnknown applies .trim() before writing to error_detail; external_run_id column remains null' : 'exact ID preserved',
      recoverableWithoutGuesses: canRecoverExact,
    },
  };

  console.log(`\n=== СТРУКТУРИРОВАННЫЙ РЕЗУЛЬТАТ ===`);
  console.log(JSON.stringify(structuredResult, null, 2));

  console.log(`\nOK: probe completed; test records preserved for audit (runTag: ${runTag})`);
} catch (error) {
  console.error('PROBE FAILED:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
  console.log(`runTag (preserved for audit): ${runTag}`);
}