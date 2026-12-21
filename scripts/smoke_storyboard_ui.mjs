/**
 * короткий smoke ЧИСТЫХ функций редактора раскадровки
 * (apps/web/src/storyboard.ts): без DOM, сети, сервера и GPU.
 *
 *   node --import tsx scripts/smoke_storyboard_ui.mjs
 */
import assert from 'node:assert/strict';
import {
  MAX_REFERENCE_ASSETS, MAX_SIZE, MIN_SIZE, SIZE_STEP, PROMPT_SECTION_KEYS,
  assetBlobKey, assetRoleLabel, clampBox, continuationModeLabel, draftFromShot,
  formatSeconds, formatTimecode, isTerminalOperationState, operationIsActive,
  operationStateLabel, parseStoryboardDeepLink, shotDraftChanges, shotDraftPayload,
  shotPromptReady, shotRunsSummary, snapToMultipleOf32, sourceBlobKey,
  storyboardApi, storyboardErrorText, totalDuration,
} from '../apps/web/src/storyboard.ts';

let checks = 0;
function check(label, fn) { fn(); checks += 1; console.log(`  ok: ${label}`); }

const shot = (overrides = {}) => ({
  id: 'SH001', title: 'План 001', duration_s: 4, width: 960, height: 544,
  reference_asset_ids: ['a'.repeat(32)], runs: [], ...overrides,
});

check('deep link: view=storyboard + project + board', () => {
  const board = 'ABCDEF0123456789abcdef0123456789';
  const parsed = parseStoryboardDeepLink(`?view=storyboard&project=p1&board=${board.toUpperCase()}`);
  assert.deepEqual(parsed, { project: 'p1', board: board.toLowerCase() });
  assert.equal(parseStoryboardDeepLink('?view=animatic'), null);
  assert.equal(parseStoryboardDeepLink('?project=x'), null);
  assert.deepEqual(parseStoryboardDeepLink('?view=storyboard'), { project: '', board: '' });
});

check('deep link: невалидный board отбрасывается', () => {
  const parsed = parseStoryboardDeepLink('?view=storyboard&project=p&board=зайчик');
  assert.deepEqual(parsed, { project: 'p', board: '' });
});

check('snapToMultipleOf32: границы и кратность', () => {
  assert.equal(snapToMultipleOf32(0), MIN_SIZE);
  assert.equal(snapToMultipleOf32(100), 96);
  assert.equal(snapToMultipleOf32(1000), 992);
  assert.equal(snapToMultipleOf32(5000), MAX_SIZE);
  assert.equal(snapToMultipleOf32(Number.NaN), MIN_SIZE);
  for (const value of [32, 96, 544, 4096]) assert.equal(snapToMultipleOf32(value), value);
  assert.equal(SIZE_STEP, 32);
});

check('формат времени', () => {
  assert.equal(formatSeconds(0), '0 с');
  assert.equal(formatSeconds(-3), '0 с');
  assert.equal(formatSeconds(23), '23 с');
  assert.equal(formatSeconds(2.25), '2.3 с');
  assert.equal(formatTimecode(0), '00:00.0');
  assert.equal(formatTimecode(65.25), '01:05.3');
  assert.equal(totalDuration([shot({ duration_s: 4 }), shot({ duration_s: 2.5 }), shot({ duration_s: Number.NaN })]), 6.5);
});

check('clampBox: валидный, слишком малый, за границами', () => {
  assert.deepEqual(clampBox([10, 10, 200, 150], 960, 544), [10, 10, 200, 150]);
  assert.equal(clampBox([0, 0, 10, 10], 960, 544), null);
  assert.deepEqual(clampBox([-50, -50, 5000, 5000], 960, 544), [0, 0, 960, 544]);
});

check('черновик: diff и PATCH-payload', () => {
  const saved = shot();
  const draft = draftFromShot(saved);
  assert.deepEqual(shotDraftChanges(draft, saved), []);
  draft.title = 'Новый заголовок';
  draft.referenceAssetIds = [...saved.reference_asset_ids, 'b'.repeat(32)];
  const changed = shotDraftChanges(draft, saved);
  assert.ok(changed.includes('title') && changed.includes('referenceAssetIds'));
  const payload = shotDraftPayload(draft, changed);
  assert.equal(payload.title, 'Новый заголовок');
  assert.equal(payload.referenceAssetIds.length, 2);
  assert.ok(!('camera' in payload));
  draft.width = 100;
  assert.equal(shotDraftPayload(draft, ['width']).width, 96);
});

check('промпт: готовность по шести секциям', () => {
  const sections = Object.fromEntries(PROMPT_SECTION_KEYS.map((key) => [key, `текст ${key}`]));
  assert.equal(shotPromptReady(shot({ prompt: { sections } })), true);
  sections.summary = '   ';
  assert.equal(shotPromptReady(shot({ prompt: { sections } })), false);
  assert.equal(shotPromptReady(shot()), false);
  assert.equal(PROMPT_SECTION_KEYS.length, 6);
});

check('тейки и операции', () => {
  const withRuns = shot({ runs: [{ completed: true, hasOutput: true }, { completed: false, hasOutput: false }, { completed: true, hasOutput: false }] });
  assert.deepEqual(shotRunsSummary(withRuns), { total: 3, completed: 2, hasOutput: 1 });
  assert.deepEqual(shotRunsSummary(shot()), { total: 0, completed: 0, hasOutput: 0 });
  assert.equal(operationStateLabel('running'), 'Выполняется');
  assert.equal(isTerminalOperationState('failed'), true);
  assert.equal(isTerminalOperationState('running'), false);
  assert.equal(operationIsActive('queued'), true);
  assert.equal(operationIsActive('cancelling'), true);
  assert.equal(operationIsActive('succeeded'), false);
});

check('подписи и ошибки', () => {
  assert.equal(assetRoleLabel('character'), 'Персонаж');
  assert.equal(assetRoleLabel('storyboard'), 'Исходник');
  assert.equal(continuationModeLabel('previous_shot'), 'Предыдущий план');
  assert.equal(continuationModeLabel(undefined), 'Без непрерывности');
  assert.match(storyboardErrorText('SB_REVISION_CONFLICT'), /конфликт ревизии/i);
  assert.equal(storyboardErrorText('NEVER_SEEN', 'подробности'), 'подробности');
  assert.equal(storyboardErrorText('NEVER_SEEN'), 'NEVER_SEEN');
  assert.equal(MAX_REFERENCE_ASSETS, 9);
});

check('ключи blob-кеша и пути API', () => {
  assert.equal(sourceBlobKey('b1', 'h1'), 'source:b1:h1');
  assert.equal(assetBlobKey('b1', 'a1', 'h1'), 'asset:b1:a1:h1');
  assert.ok(storyboardApi.assetBytes('b1', 'source').endsWith('/assets/source'));
  assert.equal(storyboardApi.operation('op1'), '/v1/storyboard/operations/op1');
  assert.equal(storyboardApi.cancelOperation('op1'), '/v1/storyboard/operations/op1/cancel');
  assert.equal(storyboardApi.writeShot('b1', 'SH002'), '/v1/storyboard/boards/b1/shots/SH002/write');
  assert.ok(storyboardApi.boards('p1').includes('projectId=p1'));
});

console.log(`storyboard-ui smoke: ${checks}/${checks} групп проверок пройдено`);
