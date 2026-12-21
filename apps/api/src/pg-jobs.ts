import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { compileDirectorPrompt, compileH3BasePrompt, compileH3Fl2VAPrompt, compileH3Ref2VAPrompt, compileQwenImageEditPrompt, compileSolarBlockingPrompt, getDirectorPromptCompleteness, inspectH3Prompt, inspectSolarBlockingPrompt, type DirectorPromptFields, type H3PromptMode } from '@qwendirector/contracts/prompt';
import { createH3WorkflowProfile, createH3RefModWorkflowProfile, deriveModelStack } from '@qwendirector/workflow-adapters/h3-profile';
import { composeStoryboardH3Prompt } from '@qwendirector/workflow-adapters/storyboard-graph';
import { prepareWorkbenchGraph, validateWorkbenchGraph, SOLAR_BLOCKING_CANVAS } from '@qwendirector/workflow-adapters/workbench-catalog';
import { validateSolarBlockingParameters, validateSolarBlockingReferences } from './solar-blocking.js';
import { resolveImageExecution } from '@qwendirector/workflow-adapters/image-execution';
import type { WorkbenchKind } from '@qwendirector/workflow-adapters/workbenches';
import { buildPlannerContinuityContext, createPlannerDecision, hashPlannerContinuityContext, normalizePlannerContinuityAudit, type PlannerContinuityAudit, type PlannerContinuityContext } from '@qwendirector/contracts/planner';
import { normalizeH3EventPlan, reviewH3EventCausality, type H3EventPlan } from '@qwendirector/contracts/h3-event-plan';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** Специальные поля задачи из раскадровки (точный промпт доски). */
export type StoryboardJobPrompt = {
  boardId: string;
  shotKey: string;
  basis: string;
  revision: number | null;
  sections: Record<string, string>;
};

/** Узкая валидация storyboard-пути; общие контракты не затрагивает. */
export function validateStoryboardJobPrompt(body: { storyboard?: StoryboardJobPrompt; length?: number; width?: number; height?: number; workflowReferenceBindings?: { workbenchKind?: string } }): void {
  const sb = body.storyboard;
  if (!sb || typeof sb !== 'object') throw new Error('INVALID_STORYBOARD_PROMPT');
  if (typeof sb.boardId !== 'string' || !/^[0-9a-f]{32}$/.test(sb.boardId)) throw new Error('INVALID_STORYBOARD_BOARD');
  if (typeof sb.shotKey !== 'string' || !/^SH[0-9]{3}$/.test(sb.shotKey)) throw new Error('INVALID_STORYBOARD_SHOT');
  if (typeof sb.basis !== 'string' || !/^[0-9a-f]{64}$/.test(sb.basis)) throw new Error('INVALID_STORYBOARD_BASIS');
  if (!sb.sections || typeof sb.sections !== 'object' || Array.isArray(sb.sections)) throw new Error('INVALID_STORYBOARD_PROMPT');
  if (body.workflowReferenceBindings?.workbenchKind) throw new Error('INVALID_STORYBOARD_WORKBENCH');
  if (!Number.isInteger(body.length) || (body.length as number) < 5 || ((body.length as number) - 5) % 17 !== 0) throw new Error('INVALID_STORYBOARD_LENGTH');
  const width = body.width as number; const height = body.height as number;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width % 32 || height % 32 || width < 32 || height < 32 || width > 4096 || height > 4096) throw new Error('INVALID_STORYBOARD_CANVAS');
}

export class PgJobRepository {
  constructor(private readonly pool: Pool) {}
  async get(id: string) {
    const r = await this.pool.query(`select j.id,j.state,j.plan_hash,j.adapter_id,j.plan_json,j.created_at,j.cancel_requested_at,
      sh.id as shot_id,sh.title as shot_title,sc.id as scene_id,sc.title as scene_title,p.id as project_id,p.name as project_name,
      a.id as attempt_id,a.state as attempt_state,a.fencing_token,a.lease_expires_at,a.heartbeat_seq,a.error_detail
      from jobs j join shots sh on sh.id=j.shot_id join scenes sc on sc.id=sh.scene_id join projects p on p.id=sc.project_id
      left join lateral (select id,state,fencing_token,lease_expires_at,heartbeat_seq,error_detail from attempts where job_id=j.id order by created_at desc limit 1) a on true
      where j.id=$1`, [id]);
    return r.rows[0] ?? null;
  }

  async createDirector(body: { project: string; scene: string; shot: string; projectId?: string; sceneId?: string; shotId?: string; idempotencyKey?: string } & DirectorPromptFields & { eventPlan?: H3EventPlan | null; plannerDecision?: { decisionHash: string; sessionId: string; continuityAudit: PlannerContinuityAudit; continuityContext?: PlannerContinuityContext; continuityContextHash?: string; provenance: { source: 'local-planner'|'llama.cpp'; model?: string; toolsUsed?: string[]; createdAt: string } }; adapterId?: string; workflow?: Record<string, any>; workflowProfileId?: string; workflowProfileName?: string; workflowReferenceBindings?: { mode?:'refmod-i2v'|'fl2va-i2v'; imageNodeIds?: string[]; audioNodeIds?: string[]; videoNodeIds?: string[]; workbenchKind?: string; outputBindings?: Record<string,string> }; references?: Array<{assetVersionId:string;filename:string;type?:'image'|'audio'|'video';role?:'picture'|'actor'|'set'|'prop'|'layout'|'first-frame'|'last-frame'|'audio'|'video'}>; width?: number; height?: number; length?: number; seed?: number; origin?: 'user'|'lab'|'system'; storyboard?: StoryboardJobPrompt }) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');

      if (body.storyboard) validateStoryboardJobPrompt(body);
      if ((body.projectId || body.sceneId || body.shotId) && !(body.projectId && body.sceneId && body.shotId)) throw new Error('INCOMPLETE_CATALOG_REFERENCE');
      const requestHash = createHash('sha256').update(canonicalJson(body)).digest('hex');
      const trimmedKey = body.idempotencyKey?.trim();
      let projectId = body.projectId, sceneId = body.sceneId, shotId = body.shotId;
      let continuityContextHash: string | undefined;
      let continuityContext: PlannerContinuityContext | undefined;

      const scopedKey = trimmedKey || (shotId ? `director:${shotId}` : undefined);
      if (scopedKey) {
        await c.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([shotId ? shotId.toLowerCase() : null, scopedKey])]);
        const priorQuery = `select j.id,j.state,j.plan_hash,j.request_hash,j.shot_id,s.id as scene_id,s.project_id,
          j.plan_json->'imageExecution' as image_execution from jobs j join shots sh on sh.id=j.shot_id join scenes s on s.id=sh.scene_id where j.idempotency_key=$1`;
        const priorFilter = shotId ? ' and j.shot_id=$2' : ' and j.director_created_catalog';
        const priorArgs = shotId ? [scopedKey, shotId] : [scopedKey];
        const prior = (await c.query(priorQuery + priorFilter, priorArgs)).rows[0];
        if (prior) {
          if (body.projectId && (prior.project_id !== body.projectId.toLowerCase() || prior.scene_id !== body.sceneId?.toLowerCase() || prior.shot_id !== body.shotId?.toLowerCase())) throw new Error('IDEMPOTENCY_CONFLICT');
          if (prior.request_hash !== requestHash) throw new Error('IDEMPOTENCY_CONFLICT');
          await c.query('ROLLBACK');
          return { ...(prior.image_execution ? { imageExecution:prior.image_execution } : {}), jobId:prior.id,state:prior.state,planHash:prior.plan_hash,replayed:true,projectId:body.projectId ?? prior.project_id,sceneId:body.sceneId ?? prior.scene_id,shotId:body.shotId ?? prior.shot_id };
        }
      }

      const quotaRaw = process.env.QWEN_MAX_PENDING_JOBS ?? '0';
      const maxPending = Number(quotaRaw);
      if (!Number.isSafeInteger(maxPending) || maxPending < 0) throw new Error('INVALID_JOB_QUOTA_CONFIG');
      if (maxPending > 0) {
        const pending = await c.query("select count(*)::int as count from jobs where state in ('awaiting_approval','queued','leased','running','cancel_requested','reconciling')");
        if (pending.rows[0].count >= maxPending) throw new Error('JOB_QUOTA_EXCEEDED');
      }
      if (projectId || sceneId || shotId) {
        if (!projectId || !sceneId || !shotId) throw new Error('INCOMPLETE_CATALOG_REFERENCE');
        const hierarchy = (await c.query(`select p.id as project_id, s.id as scene_id, sh.id as shot_id from projects p join scenes s on s.project_id=p.id join shots sh on sh.scene_id=s.id where p.id=$1 and s.id=$2 and sh.id=$3`,[projectId,sceneId,shotId])).rows[0];
        if (!hierarchy) throw new Error('CATALOG_REFERENCE_NOT_FOUND');
        if (shotId && projectId) {
          const ordered = (await c.query(`select sh.id as "shotId",sc.title as "sceneTitle",sh.title,sh.duration_seconds as "durationSeconds",
              sh.director_prompt as prompt,sh.source_metadata as "sourceMetadata"
            from scenes sc join shots sh on sh.scene_id=sc.id where sc.project_id=$1
            order by sc.position,sh.position for share of sc,sh`, [projectId])).rows;
          const references = (await c.query(`select sra.shot_id as "shotId",sra.asset_version_id as "assetVersionId",sra.logical_name as "logicalName",
              sra.media_type as "mediaType",sra.role,av.asset_kind as "assetKind"
            from shot_reference_assets sra join asset_versions av on av.id=sra.asset_version_id
            where sra.shot_id=any($1::uuid[]) order by sra.shot_id,sra.position`, [ordered.map((shot: any) => shot.shotId)])).rows;
          const refsByShot = new Map<string, any[]>();
          for (const reference of references) refsByShot.set(reference.shotId, [...(refsByShot.get(reference.shotId) ?? []), reference]);
          for (const shot of ordered) shot.references = refsByShot.get(shot.shotId) ?? [];
          continuityContext = buildPlannerContinuityContext(ordered, shotId);
          continuityContextHash = hashPlannerContinuityContext(continuityContext);
        }
      } else {
        projectId = randomUUID(); sceneId = randomUUID(); shotId = randomUUID();
        await c.query('insert into projects(id,name) values($1,$2)', [projectId, body.project]);
        await c.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, body.scene]);
        await c.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, body.shot]);
      }

      const idem = scopedKey || `director:${shotId}`;

      const promptCompleteness = getDirectorPromptCompleteness(body);
      let plannerReceipt: { decisionHash: string; sessionId: string; continuityAudit: PlannerContinuityAudit; continuityContext?: PlannerContinuityContext; continuityContextHash?: string; provenance: Record<string, unknown> } | undefined;
      if (body.plannerDecision) {
        const receipt = body.plannerDecision;
        if (!/^[a-f0-9]{64}$/.test(receipt.decisionHash) || !receipt.sessionId || !receipt.provenance || !['local-planner','llama.cpp'].includes(receipt.provenance.source) || typeof receipt.provenance.createdAt !== 'string' || !Number.isFinite(Date.parse(receipt.provenance.createdAt))) throw new Error('INVALID_PLANNER_DECISION_RECEIPT');
        const sections = { prompt: body.prompt ?? '', camera: body.camera ?? '', action: body.action ?? '', composition: body.composition ?? '', lighting: body.lighting ?? '', sound: body.sound ?? '', music: body.music ?? '', transition: body.transition ?? '' };
        let continuityAudit: PlannerContinuityAudit;
        try { continuityAudit = normalizePlannerContinuityAudit(receipt.continuityAudit); } catch { throw new Error('INVALID_PLANNER_DECISION_RECEIPT'); }
        if (receipt.continuityContextHash !== undefined && (receipt.continuityContextHash !== continuityContextHash || !/^[a-f0-9]{64}$/.test(receipt.continuityContextHash))) throw new Error('PLANNER_CONTEXT_STALE');
        if (receipt.continuityContext !== undefined && canonicalJson(receipt.continuityContext) !== canonicalJson(continuityContext)) throw new Error('PLANNER_CONTEXT_STALE');
        if (shotId && Object.values(continuityAudit.checks).some((check) => check.result !== 'not-applicable') && (!receipt.continuityContextHash || !receipt.continuityContext)) throw new Error('PLANNER_CONTEXT_HASH_REQUIRED');
        const verifiedDecision = createPlannerDecision(sections, receipt.provenance.source, receipt.provenance.model, receipt.provenance.toolsUsed, continuityAudit, receipt.continuityContext);
        if (verifiedDecision.decisionHash !== receipt.decisionHash) throw new Error('PLANNER_DECISION_FIELDS_MISMATCH');
        const session = (await c.query('select project_id,turns from director_agent_sessions where id=$1', [receipt.sessionId])).rows[0];
        if (!session || session.project_id !== projectId) throw new Error('PLANNER_DECISION_SESSION_MISMATCH');
        const recorded = (session.turns as any[]).filter((turn) => turn?.role === 'assistant' && turn?.provenance?.createdAt === receipt.provenance.createdAt).some((turn) => {
          try { return canonicalJson(JSON.parse(turn.content)) === canonicalJson({ sections, continuityAudit, ...(receipt.continuityContext ? { continuityContext:receipt.continuityContext, continuityContextHash:receipt.continuityContextHash } : {}) }) && canonicalJson(turn.provenance) === canonicalJson(receipt.provenance); } catch { return false; }
        });
        if (!recorded) throw new Error('PLANNER_DECISION_NOT_IN_SESSION');
        plannerReceipt = { decisionHash: receipt.decisionHash, sessionId: receipt.sessionId, continuityAudit, ...(receipt.continuityContext ? { continuityContext:receipt.continuityContext, continuityContextHash:receipt.continuityContextHash } : {}), provenance: receipt.provenance };
      }
      // Persist the latest director form as the shot's immutable-by-revision prompt
      // before creating the execution plan. This keeps catalog/timeline state in
      // sync with the approved job while preserving prompt revision history.
      // Путь раскадровки: точный промпт живёт на доске и в плане задачи,
      // поэтому режиссёрская форма каталога у такой задачи пустая. Пустую
      // форму НЕ записываем: она стёрла бы director_prompt существующего
      // шота и накрутила бы его ревизии без всякого нового промпта.
      // Есть содержимое (или задача не из раскадровки) — пишем как раньше.
      const directorForm = {
        prompt: body.prompt ?? '', camera: body.camera ?? '', action: body.action ?? '',
        composition: body.composition ?? '', lighting: body.lighting ?? '',
        sound: body.sound ?? '', music: body.music ?? '', transition: body.transition ?? '',
        ...(body.eventPlan ? { eventPlan: normalizeH3EventPlan(body.eventPlan) } : {}),
      };
      const hasDirectorFormContent = Object.values(directorForm).some((value) => (typeof value === 'string' ? value.trim().length > 0 : Boolean(value)));
      if (!body.storyboard || hasDirectorFormContent) {
        await c.query(`update shots
          set director_prompt=$2, prompt_revision=prompt_revision+1, plan_revision=plan_revision+1
          where id=$1`, [shotId, directorForm]);
      }
      let workflowProfile;
      if ((body.adapterId ?? 'llama.cpp') === 'comfyui') {
        let source = body.workflow;
        if (body.workflowProfileId) { const stored=(await c.query('select id,name,graph,graph_hash,boundary,reference_bindings from workflow_profiles where id=$1 and active=true',[body.workflowProfileId])).rows[0]; if (!stored) throw new Error('WORKFLOW_PROFILE_NOT_ACTIVE'); source=stored.graph; body.workflowReferenceBindings = { ...(stored.reference_bindings ?? {}), ...(stored.boundary?.outputBindings ? { outputBindings: stored.boundary.outputBindings } : {}) }; }
        if (!source) throw new Error('INVALID_WORKFLOW_PLAN');
        const workbenchKind = body.workflowReferenceBindings?.workbenchKind;
        if (workbenchKind && ['actor','scene','prop','layout','image-edit','image-generate','refmod-create','video-enhance','solar-blocking'].includes(workbenchKind)) {
          source = prepareWorkbenchGraph(workbenchKind as WorkbenchKind, source);
          const validation = validateWorkbenchGraph(workbenchKind as WorkbenchKind, source, undefined, body.workflowReferenceBindings?.outputBindings, body.workflowReferenceBindings?.imageNodeIds, body.workflowReferenceBindings?.videoNodeIds);
          workflowProfile = { schemaVersion: '1.0', id: body.workflowProfileId ?? `${workbenchKind}-custom`, name: body.workflowProfileName ?? `${workbenchKind} workbench`, graph: source, graphHash: createHash('sha256').update(canonicalJson(source)).digest('hex'), boundary: { workbenchKind, outputBindings: validation.outputBindings }, referenceBindings: { ...body.workflowReferenceBindings, imageNodeIds: validation.imageNodeIds, videoNodeIds: validation.videoNodeIds }, qualityHint: 'unknown', loras: [], modelStack: deriveModelStack(source) };
        } else workflowProfile = body.workflowReferenceBindings?.mode === 'refmod-i2v'
          ? createH3RefModWorkflowProfile(body.workflowProfileId ?? 'h3-refmod-custom', body.workflowProfileName ?? 'H3 RefMod workflow', source, body.workflowReferenceBindings)
          : createH3WorkflowProfile(body.workflowProfileId ?? 'h3-custom', body.workflowProfileName ?? 'H3 workflow', source, body.workflowReferenceBindings);
        const imageNodeCount = Object.values(workflowProfile.graph).filter((node) => node?.class_type === 'LoadImage').length;
        const boundImageCount = workflowProfile.referenceBindings?.imageNodeIds?.length ?? 0;
        if (!workbenchKind && imageNodeCount > boundImageCount) throw new Error('H3_WORKFLOW_IMAGE_BINDINGS_REQUIRED');
      }
      const submittedReferences = Array.isArray((body as any).references) ? (body as any).references : [];
      const references = submittedReferences.length
        ? submittedReferences.map((reference: any) => ({ assetVersionId: reference.assetVersionId, filename: reference.filename, type: reference.type ?? 'image', role: reference.role ?? (reference.type === 'audio' ? 'audio' : reference.type === 'video' ? 'video' : 'picture') }))
        : (await c.query('select asset_version_id as "assetVersionId",logical_name as filename,media_type as type,role from shot_reference_assets where shot_id=$1 order by position', [shotId])).rows;
      const namesUnboundImageReferences = /\bPicture\s+\d+\b/i.test([body.prompt, body.action, body.composition].filter(Boolean).join('\n'));
      if (namesUnboundImageReferences && !references.some((reference: any) => reference.type === 'image')) {
        if (workflowProfile && !('workbenchKind' in workflowProfile.boundary)) {
          throw new Error('H3_PROMPT_CONTRACT_INVALID:H3_REFERENCE_LABEL_UNBOUND');
        }
        throw new Error('WORKBENCH_IMAGE_REFERENCES_REQUIRED');
      }
      if (references.some((reference: any) => typeof reference.assetVersionId !== 'string' || typeof reference.filename !== 'string')) throw new Error('INVALID_REFERENCE_PLAN');
      if (references.some((reference: any) => !['picture','actor','set','prop','layout','first-frame','last-frame','audio','video'].includes(reference.role) || (reference.type === 'audio' && reference.role !== 'audio') || (reference.type === 'video' && reference.role !== 'video') || (reference.type !== 'audio' && reference.type !== 'video' && ['audio','video'].includes(reference.role)) || (['first-frame','last-frame'].includes(reference.role) && reference.type !== 'image'))) throw new Error('INVALID_REFERENCE_ROLE');
      if (references.length) {
        const ids = references.map((reference: any) => reference.assetVersionId);
        const found = await c.query('select id,mime_type from asset_versions where id = any($1::uuid[])', [ids]);
        if (found.rowCount !== new Set(ids).size) throw new Error('REFERENCE_ASSET_NOT_FOUND');
        const mimeById = new Map(found.rows.map((row:any)=>[row.id, String(row.mime_type)]));
        if (references.some((reference:any) => reference.type === 'audio' ? !mimeById.get(reference.assetVersionId)?.startsWith('audio/') : reference.type === 'video' ? !mimeById.get(reference.assetVersionId)?.startsWith('video/') : !mimeById.get(reference.assetVersionId)?.startsWith('image/'))) throw new Error('REFERENCE_MIME_MISMATCH');
      }
      if (workflowProfile && 'workbenchKind' in workflowProfile.boundary && workflowProfile.boundary.workbenchKind === 'video-enhance' && references.some((reference:any) => reference.type !== 'video')) throw new Error('VIDEO_ENHANCE_VIDEO_REFERENCE_REQUIRED');
      if (workflowProfile && 'workbenchKind' in workflowProfile.boundary && workflowProfile.boundary.workbenchKind === 'solar-blocking') {
        // Exactly one Blender structure video and one first-frame image, any order.
        validateSolarBlockingReferences(references);
      }
      if (workflowProfile && 'workbenchKind' in workflowProfile.boundary && workflowProfile.boundary.workbenchKind !== 'video-enhance' && workflowProfile.boundary.workbenchKind !== 'solar-blocking' && references.some((reference:any) => reference.type !== 'image')) throw new Error('WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
      if (workflowProfile && 'workbenchKind' in workflowProfile.boundary && workflowProfile.boundary.workbenchKind === 'video-enhance') {
        const expected = workflowProfile.referenceBindings?.videoNodeIds?.length ?? 0;
        if (references.filter((reference: any) => reference.type === 'video').length !== expected || expected !== 1) throw new Error('VIDEO_ENHANCE_REFERENCE_COUNT_MISMATCH');
      }
      if (workflowProfile && 'workbenchKind' in workflowProfile.boundary && workflowProfile.boundary.workbenchKind !== 'refmod-create' && workflowProfile.boundary.workbenchKind !== 'video-enhance' && workflowProfile.boundary.workbenchKind !== 'solar-blocking') {
        const expected = workflowProfile.referenceBindings?.imageNodeIds?.length ?? 0;
        if (references.filter((reference: any) => reference.type === 'image').length !== expected) throw new Error('WORKBENCH_IMAGE_REFERENCE_COUNT_MISMATCH');
      }
      if (workflowProfile?.referenceBindings?.mode === 'refmod-i2v' && references.some((reference:any) => reference.type !== 'image')) throw new Error('H3_REFMOD_REFERENCE_MEDIA_UNSUPPORTED');
      if (workflowProfile && !('workbenchKind' in workflowProfile.boundary) && workflowProfile.boundary.mode === 'fl2va-i2v') {
        const frames = references.filter((reference: any) => reference.type === 'image');
        if (references.length !== 2 || frames.length !== 2 || frames.filter((reference: any) => reference.role === 'first-frame').length !== 1 || frames.filter((reference: any) => reference.role === 'last-frame').length !== 1) throw new Error('H3_FL2VA_FIRST_AND_LAST_FRAME_REFERENCES_REQUIRED');
      }
      if (workflowProfile && !('workbenchKind' in workflowProfile.boundary) && workflowProfile.boundary.mode === 'i2va-i2v') {
        const frames = references.filter((reference: any) => reference.type === 'image');
        if (frames.length !== 1 || frames[0].role !== 'first-frame') throw new Error('H3_I2VA_FIRST_FRAME_REFERENCE_REQUIRED');
      }
      if (workflowProfile && !('workbenchKind' in workflowProfile.boundary)) {
        const bindings = workflowProfile.referenceBindings ?? {};
        if (references.filter((reference:any) => reference.type === 'image').length !== (bindings.imageNodeIds?.length ?? 0)) throw new Error('H3_WORKFLOW_IMAGE_REFERENCE_COUNT_MISMATCH');
        if (references.filter((reference:any) => reference.type === 'audio').length !== (bindings.audioNodeIds?.length ?? 0)) throw new Error('H3_WORKFLOW_AUDIO_REFERENCE_COUNT_MISMATCH');
        if (references.filter((reference:any) => reference.type === 'video').length !== (bindings.videoNodeIds?.length ?? 0)) throw new Error('H3_WORKFLOW_VIDEO_REFERENCE_COUNT_MISMATCH');
      }
      const boundaryMode = workflowProfile && !('workbenchKind' in workflowProfile.boundary) ? workflowProfile.boundary.mode : undefined;
      const planLength = boundaryMode === 'fl2va-i2v' || boundaryMode === 'i2va-i2v' ? Number(body.length ?? 124) : body.length;
      const workbenchKind = workflowProfile && 'workbenchKind' in workflowProfile.boundary ? workflowProfile.boundary.workbenchKind : undefined;
      if (workbenchKind === 'solar-blocking') validateSolarBlockingParameters({ width: body.width, height: body.height, length: body.length });
      const h3PromptMode: H3PromptMode | undefined = workbenchKind ? undefined : boundaryMode === 'fl2va-i2v' ? 'fl2va' : boundaryMode === 'i2va-i2v' ? 'i2va' : workflowProfile ? 'ref2va' : undefined;
      const eventPlan = body.eventPlan ? normalizeH3EventPlan(body.eventPlan, Number(planLength ?? body.length ?? 124)) : undefined;
      if (eventPlan && !h3PromptMode) throw new Error('H3_EVENT_PLAN_REQUIRES_H3_WORKFLOW');
      const { eventPlan: _eventPlanInput, ...basePromptFields } = body;
      const promptFields: DirectorPromptFields = { ...basePromptFields, ...(eventPlan ? { eventPlan } : {}) };
      // Путь раскадровки — точный шестисекционный промпт доски
      // (маркеры нормализованы, общие секции НЕ вставляются повторно).
      // inspectH3Prompt ниже выполняется для всех h3-режимов без обходов.
      const compiledPrompt = body.storyboard
        ? composeStoryboardH3Prompt(body.storyboard.sections)
        : workbenchKind
        ? workbenchKind === 'image-edit' ? compileQwenImageEditPrompt(promptFields, references)
          : workbenchKind === 'solar-blocking' ? compileSolarBlockingPrompt(promptFields, references, SOLAR_BLOCKING_CANVAS.length)
          : compileDirectorPrompt(promptFields)
        : boundaryMode === 'fl2va-i2v' ? compileH3Fl2VAPrompt(promptFields, Number(planLength))
          : boundaryMode === 'i2va-i2v' ? compileH3BasePrompt(promptFields, { mode: 'i2va', frameCount: Number(planLength ?? 124) })
          : boundaryMode === undefined || boundaryMode === 'r2v-2stage-veda' || boundaryMode === 'refmod-i2v' ? compileH3Ref2VAPrompt(promptFields, references, Number(planLength ?? body.length ?? 124))
            : compileDirectorPrompt(promptFields);
      const promptInspection = h3PromptMode ? {
        schemaVersion: 'qwendirector-h3-prompt-inspection/v1',
        mode: h3PromptMode,
        frameCount: Number(planLength ?? body.length ?? 124),
        findings: inspectH3Prompt(compiledPrompt, {
          mode: h3PromptMode,
          frameCount: Number(planLength ?? body.length ?? 124),
          referenceCounts: references.reduce((counts: { image:number; video:number; audio:number }, reference: any) => {
            counts[reference.type === 'audio' ? 'audio' : reference.type === 'video' ? 'video' : 'image'] += 1;
            return counts;
          }, { image:0, video:0, audio:0 }),
        }),
      } : undefined;
      if (promptInspection?.findings.some((finding) => finding.severity === 'error')) throw new Error(`H3_PROMPT_CONTRACT_INVALID:${promptInspection.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code).join(',')}`);
      if (workbenchKind === 'solar-blocking') {
        const solarFindings = inspectSolarBlockingPrompt(compiledPrompt, { frameCount: SOLAR_BLOCKING_CANVAS.length });
        if (solarFindings.some((finding) => finding.severity === 'error')) throw new Error(`H3_PROMPT_CONTRACT_INVALID:${solarFindings.filter((finding) => finding.severity === 'error').map((finding) => finding.code).join(',')}`);
      }
      const imageExecution = workflowProfile && (workbenchKind === 'image-edit' || workbenchKind === 'image-generate')
        ? resolveImageExecution(workbenchKind, workflowProfile.graph, body) : undefined;
      const plan = { ...(imageExecution ? { imageExecution } : {}), project: body.project, scene: body.scene, shot: body.shot, catalog: { projectId, sceneId, shotId }, prompt: compiledPrompt, promptCompleteness, ...(promptInspection ? { promptInspection } : {}), width: body.width, height: body.height, length: planLength, seed: body.seed, ...(plannerReceipt ? { plannerDecision: plannerReceipt } : {}), directorFields: { ...promptFields, references }, ...(eventPlan ? { eventPlan, eventCausalityReview:reviewH3EventCausality(eventPlan) } : {}), references, workflowProfile };
      const planHash = createHash('sha256').update(canonicalJson(imageExecution ? JSON.parse(JSON.stringify(plan)) : plan)).digest('hex');
      const adapterId = body.adapterId ?? 'llama.cpp';
      // New comfyui jobs always require receipt persistence; the client cannot weaken it.
      const requiredCapabilities = { ...(imageExecution ? { imageExecutionVersion: imageExecution.version, planIntegrityVersion: 1 } : {}), ...(adapterId === 'comfyui' ? { receiptPersistenceVersion: 1 } : {}) };
      const inserted = await c.query(`insert into jobs (id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json,origin,director_created_catalog) values($1,$2,'awaiting_approval',$3,$4,$5,$6,$7,$8,$9,$10) returning id,state`, [randomUUID(), shotId, planHash, idem, requestHash, requiredCapabilities, adapterId, plan, body.origin ?? 'user', Boolean(trimmedKey && !body.shotId)]);
      const result = { jobId: inserted.rows[0].id, state: inserted.rows[0].state, planHash, replayed: false, ...(imageExecution ? { imageExecution } : {}) };
      await c.query('COMMIT');
      return { ...result, projectId, sceneId, shotId };
    } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
  }

  async create(body: { shotId: string; planHash: string; requestHash: string; idempotencyKey: string; requiredCapabilities?: Record<string, unknown>; adapterId?: string; plan?: Record<string, unknown> }) {
    const required = { ...body.requiredCapabilities };
    // New comfyui jobs always require receipt persistence; override any client weakening attempt.
    if (body.adapterId === 'comfyui') required.receiptPersistenceVersion = 1;
    if (body.adapterId === 'comfyui' && body.plan?.imageExecution !== undefined) required.imageExecutionVersion = 1;
    const inserted = await this.pool.query(`insert into jobs
      (id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json)
      values($1,$2,'awaiting_approval',$3,$4,$5,$6,$7,$8)
      on conflict(shot_id,idempotency_key) do nothing returning *`,
    [randomUUID(),body.shotId,body.planHash,body.idempotencyKey,body.requestHash,required,body.adapterId ?? null,body.plan ?? {}]);
    const row = inserted.rows[0] ?? (await this.pool.query(
      'select * from jobs where shot_id=$1 and idempotency_key=$2', [body.shotId,body.idempotencyKey])).rows[0];
    if (row.plan_hash !== body.planHash || row.request_hash !== body.requestHash) throw new Error('IDEMPOTENCY_CONFLICT');
    return { jobId: row.id, state: row.state, replayed: !inserted.rowCount };
  }

  async approve(id: string, planHash: string, actor: string, retryBudget = 0) {
    if (!actor || !Number.isSafeInteger(retryBudget) || retryBudget < 0) throw new Error('INVALID_INPUT');
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const row = (await c.query('select * from jobs where id=$1 for update',[id])).rows[0];
      if (!row) throw new Error('NOT_FOUND');
      if (row.plan_hash !== planHash) throw new Error('APPROVAL_REQUIRED');
      if (row.state !== 'awaiting_approval') throw new Error('INVALID_STATE');
      if (row.adapter_id === 'comfyui' && row.required_capabilities?.comfyInventory?.version !== 1) throw new Error('COMFY_REQUIREMENTS_UNKNOWN');
      await c.query('insert into approvals(id,job_id,plan_hash,approved_by,retry_budget) values($1,$2,$3,$4,$5)',[randomUUID(),id,planHash,actor,retryBudget]);
      await c.query("update jobs set state='queued' where id=$1",[id]);
      await c.query('COMMIT');
      return { jobId:id, state:'queued' };
    } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }

  async cancel(id: string) {
    const r = await this.pool.query(`update jobs set state=case when state in ('leased','running','cancel_requested')
      then 'cancel_requested' else 'cancelled' end, cancel_requested_at=now()
      where id=$1 and state in ('draft','awaiting_approval','queued','leased','running','cancel_requested','cancelled') returning state`,[id]);
    if (!r.rowCount) throw new Error('INVALID_STATE');
    return { jobId:id, state:r.rows[0].state };
  }

  async retry(id: string, actor: string) {
    if (!actor?.trim()) throw new Error('INVALID_ACTOR');
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const job = (await c.query('select state from jobs where id=$1 for update', [id])).rows[0];
      if (!job) throw new Error('NOT_FOUND');
      if (job.state !== 'failed') throw new Error('INVALID_STATE');
      const approval = (await c.query('select retry_budget from approvals where job_id=$1 order by approved_at desc limit 1', [id])).rows[0];
      const budget = Number(approval?.retry_budget ?? 0);
      const failures = Number((await c.query("select count(*)::int as count from attempts where job_id=$1 and state='failed'", [id])).rows[0].count);
      if (failures > budget) throw new Error('RETRY_BUDGET_EXHAUSTED');
      await c.query("update jobs set state='awaiting_approval' where id=$1", [id]);
      await c.query('COMMIT');
      return { jobId:id, state:'awaiting_approval', remainingRetryBudget:Math.max(0, budget - failures) };
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
}
