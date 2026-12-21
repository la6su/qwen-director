/**
 * PostgreSQL-смоук пути раскадровки в НАСТОЯЩЕМ PgJobRepository.createDirector:
 * реальная тестовая PostgreSQL (QWEN_TEST_DATABASE_URL, loopback, только
 * *_test-БД), НАСТОЯЩИЙ репозиторий (без mock), БЕЗ ComfyUI и без запуска
 * всего приложения.
 *
 * Покрыто (P2-5 и связка с P2-4):
 * - storyboard-задача с пустой режиссёрской формой НЕ затирает
 *   director_prompt существующего шота и НЕ накручивает
 *   prompt_revision/plan_revision (сравнение до и после);
 * - тот же запрос повтором — идемпотентный replay (тот же jobId);
 *   другой текст секций при том же ключе идемпотентности —
 *   IDEMPOTENCY_CONFLICT;
 * - storyboard-задача в форме prepare (адаптер comfyui, реальный граф
 *   H3 Ref2AV, референсы) создаёт задачу и НЕ трогает director_prompt;
 * - многошотовый detailed_description компилируется в план задачи с
 *   таймкодами среза «At MM:SS.mmm,» (P2-4 на уровне репозитория);
 * - storyboard-задача с непустой режиссёрской формой — пишет форму
 *   (ревизии +1); не-storyboard задача — пишет форму как раньше;
 * - битые storyboard-поля отклоняются узкой валидацией ДО вставок.
 *
 * Очистка: все созданные строки удаляются в finally.
 */
import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgJobRepository } from '../apps/api/src/pg-jobs.ts';
import { buildStoryboardH3Ref2AVGraph } from '../packages/workflow-adapters/src/storyboard-graph-build.ts';
import { composeStoryboardH3Prompt } from '../packages/workflow-adapters/src/storyboard-graph.ts';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const repo = new PgJobRepository(pool);

const boardId = 'a1'.repeat(16);
const basis = 'b'.repeat(64);
// Секции с тегами <Picture 1>/<Picture 2>: согласованы с двумя референсами.
const sections = (overrides = {}) => ({
  subject_definitions: '<Picture 1> — герой; <Picture 2> — сцена. Использовать только по роли.',
  summary: 'Короткое описание кадра.',
  retention_analysis: '<Picture 1> (визуальная ответственность в [Shot 1]): частично сохраняется.',
  detailed_description: '[Shot 1: 0-4 seconds] Медленный наезд, герой идёт к двери.',
  overall_soundscape: 'Атмосфера места и фоли действия.',
  non_diegetic_music: 'N/A',
  ...overrides,
});

let checks = 0;
const check = async (label, fn) => { await fn(); checks += 1; console.log(`  ok: ${label}`); };

const project = randomUUID();
const scene = randomUUID();
const shot = randomUUID();
const assetIds = [randomUUID(), randomUUID()];
const initialForm = { prompt: 'Исходный режиссёрский промпт шота', camera: 'Статичная камера' };
try {
  await pool.query('insert into projects(id,name) values($1,$2)', [project, 'PG storyboard smoke']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [scene, project, 'Сцена смоука']);
  await pool.query(
    'insert into shots(id,scene_id,title,position,director_prompt,prompt_revision,plan_revision) values($1,$2,$3,1,$4::jsonb,7,3)',
    [shot, scene, 'SH001', JSON.stringify(initialForm)],
  );
  for (const [index, assetId] of assetIds.entries()) {
    await pool.query(
      'insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance) values($1,$2,3,$3,$4,$5::jsonb)',
      [assetId, `${index}${'0'.repeat(63)}`, 'image/png', `stub/storyboard-pg/${assetId}`, JSON.stringify({ source: 'smoke' })],
    );
  }
  const readShot = async () => (await pool.query('select director_prompt,prompt_revision,plan_revision from shots where id=$1', [shot])).rows[0];
  const jobCount = async () => Number((await pool.query('select count(*)::int as count from jobs where shot_id=$1', [shot])).rows[0].count);
  const planRow = async (jobId) => (await pool.query('select plan_json from jobs where id=$1', [jobId])).rows[0].plan_json;

  // Реальный граф раскадровки (тот же построитель, что и у маршрута prepare).
  const built = buildStoryboardH3Ref2AVGraph({
    sections: sections(), width: 960, height: 544, durationSeconds: 4,
    refImageNames: ['storyboard-smoke-r1.png', 'storyboard-smoke-r2.png'], seed: 0,
  });
  assert.equal(built.length, 107);
  const references = assetIds.map((assetId, index) => ({
    assetVersionId: assetId, filename: `storyboard-smoke-r${index + 1}.png`, type: 'image', role: 'picture',
  }));
  const sbBody = (overrides = {}) => ({
    project: 'PG-смоук', scene: 'Сцена смоука', shot: 'SH001',
    projectId: project, sceneId: scene, shotId: shot,
    storyboard: { boardId, shotKey: 'SH001', basis, revision: 3, sections: sections() },
    width: 960, height: 544, length: 107,
    ...overrides,
  });

  let firstJobId = '';
  await check('storyboard-задача не затирает director_prompt и не накручивает ревизии (P2-5)', async () => {
    const before = await readShot();
    assert.equal(before.prompt_revision, 7);
    assert.equal(before.plan_revision, 3);
    const created = await repo.createDirector(sbBody({ idempotencyKey: `sb:${'d'.repeat(64)}` }));
    assert.equal(created.state, 'awaiting_approval');
    assert.equal(created.replayed, false);
    firstJobId = String(created.jobId);
    const after = await readShot();
    assert.deepEqual(after.director_prompt, before.director_prompt, 'director_prompt не затёрт пустой формой');
    assert.equal(after.prompt_revision, 7, 'prompt_revision не накручен без нового промпта');
    assert.equal(after.plan_revision, 3, 'plan_revision не накручен без нового промпта');
    // Точный промпт доски — в плане задачи.
    const plan = await planRow(created.jobId);
    assert.ok(String(plan.prompt).startsWith('subject_definitions:'), 'план содержит точный промпт доски');
    assert.ok(String(plan.prompt).includes('[Shot 1] (0-4 seconds)'), 'маркер нормализован');
    assert.equal(plan.prompt, composeStoryboardH3Prompt(sections()), 'промпт плана совпадает с компиляцией секций');
  });

  await check('повтор того же запроса — идемпотентный replay; другой текст секций — конфликт', async () => {
    const before = await readShot();
    const jobsBefore = await jobCount();
    const replay = await repo.createDirector(sbBody({ idempotencyKey: `sb:${'d'.repeat(64)}` }));
    assert.ok(firstJobId, 'первая задача существовала');
    assert.equal(String(replay.jobId), firstJobId, 'replay вернул ту же задачу');
    assert.equal(replay.replayed, true);
    assert.equal(replay.state, 'awaiting_approval');
    // Конфликт: тот же ключ идемпотентности, другой текст секций.
    await assert.rejects(
      () => repo.createDirector(sbBody({ idempotencyKey: `sb:${'d'.repeat(64)}`, storyboard: { boardId, shotKey: 'SH001', basis, revision: 3, sections: sections({ summary: 'Совсем другой текст.' }) } })),
      /IDEMPOTENCY_CONFLICT/,
    );
    const after = await readShot();
    assert.deepEqual(after.director_prompt, before.director_prompt, 'идемпотентные операции не тронули промпт шота');
    assert.equal(after.prompt_revision, before.prompt_revision);
    assert.equal(await jobCount(), jobsBefore, 'ни replay, ни конфликт не создали новых задач');
  });

  await check('форма prepare (comfyui + реальный граф + референсы): задача создана, director_prompt цел', async () => {
    const before = await readShot();
    const created = await repo.createDirector(sbBody({
      idempotencyKey: `sb:${'e'.repeat(64)}`,
      adapterId: 'comfyui',
      workflow: built.graph,
      workflowReferenceBindings: built.referenceBindings,
      references,
      seed: 0,
    }));
    assert.equal(created.state, 'awaiting_approval');
    assert.equal(created.replayed, false);
    const after = await readShot();
    assert.deepEqual(after.director_prompt, before.director_prompt, 'полная форма prepare не тронула director_prompt (P2-5)');
    assert.equal(after.prompt_revision, before.prompt_revision);
    assert.equal(after.plan_revision, before.plan_revision);
    const plan = await planRow(created.jobId);
    assert.ok(plan.workflowProfile, 'профиль графа сохранён в плане');
    assert.equal(plan.prompt, composeStoryboardH3Prompt(sections()));
    assert.equal(plan.references.length, 2);
    assert.equal(plan.length, 107);
  });

  await check('P2-4: многошотовый текст компилируется в план с таймкодами среза', async () => {
    const multiSections = sections({
      detailed_description: '[Shot 1: 0-2 seconds] <Picture 1> входит в кадр. [Shot 2: 2-4 seconds] <Picture 2> обходит героя.',
    });
    const created = await repo.createDirector(sbBody({
      idempotencyKey: `sb:${'f'.repeat(64)}`,
      storyboard: { boardId, shotKey: 'SH001', basis, revision: 3, sections: multiSections },
      adapterId: 'comfyui',
      workflow: built.graph,
      workflowReferenceBindings: built.referenceBindings,
      references,
      seed: 0,
    }));
    const plan = await planRow(created.jobId);
    assert.ok(String(plan.prompt).includes('[Shot 1] (0-2 seconds)'), 'маркер первого шота нормализован');
    assert.ok(String(plan.prompt).includes('[Shot 2] At 00:02.000, (2-4 seconds)'), 'второй шот получил таймкод среза');
  });

  await check('storyboard-задача с непустой режиссёрской формой — пишет (ревизии +1)', async () => {
    const created = await repo.createDirector(sbBody({
      idempotencyKey: `sb:${'0'.repeat(64)}`,
      prompt: 'Новая режиссёрская форма', camera: 'Наезд',
    }));
    assert.equal(created.replayed, false);
    const after = await readShot();
    assert.equal(after.prompt_revision, 8, 'содержимая форма накрутила prompt_revision');
    assert.equal(after.plan_revision, 4);
    assert.equal(after.director_prompt.prompt, 'Новая режиссёрская форма');
    assert.equal(after.director_prompt.camera, 'Наезд');
  });

  await check('не-storyboard задача пишет форму как раньше', async () => {
    const created = await repo.createDirector({
      project: 'PG-смоук', scene: 'Сцена смоука', shot: 'SH001',
      projectId: project, sceneId: scene, shotId: shot,
      idempotencyKey: `plain:${'1'.repeat(64)}`,
      prompt: 'Обычная режиссёрская задача',
    });
    assert.equal(created.replayed, false);
    const after = await readShot();
    assert.equal(after.prompt_revision, 9);
    assert.equal(after.director_prompt.prompt, 'Обычная режиссёрская задача');
  });

  await check('битые storyboard-поля отклоняются ДО вставок', async () => {
    const jobsBefore = await jobCount();
    await assert.rejects(
      () => repo.createDirector(sbBody({ idempotencyKey: `sb:${'2'.repeat(64)}`, storyboard: { boardId: 'A'.repeat(32), shotKey: 'SH001', basis, revision: 3, sections: sections() } })),
      /INVALID_STORYBOARD_BOARD/,
    );
    await assert.rejects(
      () => repo.createDirector(sbBody({ idempotencyKey: `sb:${'3'.repeat(64)}`, length: 106 })),
      /INVALID_STORYBOARD_LENGTH/,
    );
    await assert.rejects(
      () => repo.createDirector(sbBody({ idempotencyKey: `sb:${'4'.repeat(64)}`, storyboard: { boardId, shotKey: 'SH1', basis, revision: 3, sections: sections() } })),
      /INVALID_STORYBOARD_SHOT/,
    );
    assert.equal(await jobCount(), jobsBefore, 'отклонённые тела не вставили задач');
    const after = await readShot();
    assert.equal(after.prompt_revision, 9, 'отклонённые тела не тронули промпт шота');
  });

  console.log(`storyboard pg-jobs smoke: ${checks} проверок пройдено`);
} finally {
  await pool.query('delete from jobs where shot_id=$1', [shot]).catch(() => {});
  await pool.query('delete from asset_versions where id = any($1::uuid[])', [assetIds]).catch(() => {});
  await pool.query('delete from shots where id=$1', [shot]).catch(() => {});
  await pool.query('delete from scenes where id=$1', [scene]).catch(() => {});
  await pool.query('delete from projects where id=$1', [project]).catch(() => {});
  await pool.end();
}