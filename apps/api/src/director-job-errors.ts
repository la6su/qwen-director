/**
 * Маппер ошибок создания задачи Director (POST /v1/director/jobs) в HTTP-статусы.
 * Чистая функция: тестируется без БД и приложения (scripts/smoke_storyboard_jobs.mjs).
 *
 * Семантика полностью повторяет прежний инлайновый маппер маршрута; добавлено
 * только одно правило: коды контракта раскадровки (INVALID_STORYBOARD_* /
 * STORYBOARD_*) — ошибки входных данных → 400. Раньше часть из них проваливалась
 * в 500: INVALID_STORYBOARD_PROMPT_SECTION (пустая секция точного промпта),
 * INVALID_STORYBOARD_DURATION, STORYBOARD_REFERENCE_TAG_*,
 * STORYBOARD_UNCONNECTED_MEDIA_TAG, STORYBOARD_MOTION_CONTEXT_* и другие коды
 * валидаторов раскадровки.
 *
 * Остальные статусы без изменений: JOB_QUOTA_EXCEEDED → 429;
 * IDEMPOTENCY_CONFLICT / PLANNER_CONTEXT_STALE → 409;
 * CATALOG_REFERENCE_NOT_FOUND → 404; перечисленные коды каталога/промпта/графа
 * → 400; всё неизветсное → 500.
 */
export function directorJobErrorStatus(code: string): number {
  if (code.startsWith('INVALID_STORYBOARD_') || code.startsWith('STORYBOARD_')) return 400;
  return code === 'JOB_QUOTA_EXCEEDED' ? 429
    : code === 'CATALOG_REFERENCE_NOT_FOUND' ? 404
    : code === 'IDEMPOTENCY_CONFLICT' || code === 'PLANNER_CONTEXT_STALE' ? 409
    : code === 'INVALID_WORKFLOW_PLAN' || code === 'EMPTY_DIRECTOR_PROMPT' || code === 'PLANNER_CONTEXT_HASH_REQUIRED' || code === 'PLANNER_CONTEXT_HASH_INVALID' || code === 'INVALID_PLANNER_DECISION_RECEIPT' || code.startsWith('PLANNER_DECISION_') || code.startsWith('PLANNER_AUDIT_') || code === 'WORKFLOW_PROFILE_NOT_ACTIVE' || code === 'REFERENCE_ASSET_NOT_FOUND' || code === 'REFERENCE_MIME_MISMATCH' || code === 'INVALID_REFERENCE_PLAN' || code === 'INVALID_REFERENCE_ROLE' || code === 'INCOMPLETE_CATALOG_REFERENCE' || code === 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED' || code === 'WORKBENCH_IMAGE_REFERENCES_REQUIRED' || code === 'WORKBENCH_IMAGE_REFERENCE_COUNT_MISMATCH' || code.startsWith('WORKBENCH_IMAGE_BINDINGS_') || code.startsWith('H3_REFMOD_REFERENCE_MEDIA_') || code.startsWith('IMAGE_EXECUTION_') || code === 'IMAGE_EDIT_BOUNDARY_INVALID' || code === 'IMAGE_GENERATE_BOUNDARY_INVALID' || code === 'IMAGE_EDIT_SAMPLER_MUST_USE_REFERENCE_LATENT' || code.startsWith('IMAGE_EDIT_REFERENCE_') || code.startsWith('H3_PROMPT_CONTRACT_') || code.startsWith('H3_EVENT_') || code.startsWith('H3_WORKFLOW_') || code.startsWith('H3_VEDA_') || code.startsWith('H3_I2VA_') || code.startsWith('H3_FL2VA_') || code.startsWith('UNSUPPORTED_VEDA_') || code.startsWith('INVALID_VEDA_') || code === 'INVALID_FL2VA_H3_LENGTH' || code === 'INVALID_H3_I2V_LENGTH' ? 400
    : 500;
}