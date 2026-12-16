import type { Pool, PoolClient } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { PgJobRepository } from './pg-jobs.js';
import type { AssetStorage } from '@qwendirector/storage';
import { createH3WorkflowProfile, type H3WorkflowProfile } from '@qwendirector/workflow-adapters/h3-profile';
import { parseMiniMaxDirectorTimeline, minimaxDirectorMediaKey } from '@qwendirector/workflow-adapters/minimax-director-timeline';
import { buildMiniMaxDirectorDesignProposal } from '@qwendirector/workflow-adapters/minimax-director-plan';
import { normalizeMontageShotMetadata, type MontageShotMetadata } from '@qwendirector/contracts/planner';
import { normalizeH3EventPlan } from '@qwendirector/contracts/h3-event-plan';
import { withCheckedGate } from './gate-security-transaction.js';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function manifestHash(manifest: unknown): string {
  return createHash('sha256').update(canonicalJson(manifest)).digest('hex');
}

// Both the result view and selection must use the same manifest eligibility rule.
function selectableOutputExists(jobId: string, assetId: string) {
  return `exists(
    select 1 from attempts sa
    join attempt_assets saa on saa.attempt_id = sa.id
    left join attempt_manifests sm on sm.attempt_id = sa.id
    where sa.job_id = ${jobId} and saa.asset_version_id = ${assetId} and sa.state = 'succeeded'
      and case
        when sm.attempt_id is null then true
        when jsonb_typeof(sm.manifest) <> 'object' then false
        when not (sm.manifest ? 'outputs') then true
        when jsonb_typeof(sm.manifest->'outputs') = 'array' then exists (
          select 1 from jsonb_array_elements(sm.manifest->'outputs') output
          where lower(output->>'assetVersionId') = lower(saa.asset_version_id::text)
        )
        else false
      end
  )`;
}

export class PgAttemptRepository {
  // Operator-only pool for the admin gate surface (claim/intake gates, drain
  // snapshot). When absent, those methods fail closed BEFORE any query with
  // GATE_OPERATOR_UNCONFIGURED — there is no fallback to the runtime pool.
  // All gate methods now use withCheckedGate for full attestation and refuse
  // unsafe configurations. Other methods stay on the runtime pool unchanged.
  private readonly operatorPool?: Pool;
  async ready() { await this.pool.query('select 1'); return true; }
  async close() {
    await this.pool.end();
    if (this.operatorPool && this.operatorPool !== this.pool) await this.operatorPool.end();
  }
  get jobs() { return new PgJobRepository(this.pool); }
  constructor(private readonly pool: Pool, operatorPool?: Pool) { this.operatorPool = operatorPool; }

  // All gate methods now use withCheckedGate for full attestation. The old
  // requireOperatorPool barrier is removed because all operator-only methods
  // have been migrated to the checked transaction wrapper. No env/flag bypass.

  async claimNext(nodeId = process.env.QWEN_NODE_ID ?? 'local', comfyProbeId?: string) {
    return this.claim(undefined, nodeId, 60, comfyProbeId);
  }

  async claim(jobId: string | undefined, nodeId = process.env.QWEN_NODE_ID ?? 'local', leaseSeconds = 60, comfyProbeId?: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Registration and heartbeat lock the same row. Read the committed
      // inventory in a fresh statement after a concurrent replacement finishes.
      await client.query('select id from nodes where id=$1 for update', [nodeId]);
      const job = await client.query(`select j.id,j.plan_hash,j.adapter_id,j.plan_json,j.required_capabilities
        from jobs j join nodes n on n.id=$2
        where ($1::uuid is null or j.id=$1) and j.state='queued'
          and director_route_status(j.adapter_id,j.required_capabilities,n.capabilities,n.status,n.heartbeat_at)='compatible'
          and (j.adapter_id is distinct from 'comfyui' or n.capabilities #>> '{comfyInventory,probeId}'=$3::text)
          and not exists (select from attempts a where a.node_id=n.id and a.state in ('leased','running','unknown'))
        order by j.created_at,j.id for update of j skip locked limit 1`, [jobId ?? null,nodeId,comfyProbeId ?? null]);
      if (!job.rowCount) {
        if (jobId) throw new Error('INVALID_STATE');
        await client.query('COMMIT'); return null;
      }
      const candidate = job.rows[0];
      jobId = candidate.id;
      const approval = candidate.required_capabilities?.planIntegrityVersion === 1
        ? (await client.query('select plan_hash from approvals where job_id=$1 order by approved_at desc, id desc limit 1', [jobId])).rows[0]
        : undefined;
      const busy = await client.query(`select 1 from attempts where job_id=$1 and state in ('leased','running','unknown') for update`, [jobId]);
      if (busy.rowCount) throw new Error('RESOURCE_BUSY');
      const token = await client.query(`select coalesce(max(fencing_token),0)+1 as token from attempts where job_id=$1`, [jobId]);
      const attemptId = crypto.randomUUID();
      const result = await client.query(`insert into attempts(id,job_id,node_id,fencing_token,attempt_key,state,lease_expires_at) values($1,$2,$3,$4,$5,'leased',now()+($6 * interval '1 second')) returning id,fencing_token`, [attemptId, jobId, nodeId, token.rows[0].token, `${jobId}:${attemptId}`, leaseSeconds]);
      await client.query(`update jobs set state='leased' where id=$1`, [jobId]);
      await client.query('COMMIT'); return { ...result.rows[0], jobId, planHash:candidate.plan_hash, approvedPlanHash:approval?.plan_hash, adapterId:candidate.adapter_id, plan:candidate.plan_json, requiredCapabilities:candidate.required_capabilities, fencingToken:Number(result.rows[0].fencing_token) };
    } catch (error) { await client.query('ROLLBACK'); if ((error as { code?: string }).code === '23505') throw new Error('RESOURCE_BUSY'); throw error; } finally { client.release(); }
  }

  async heartbeat(attemptId: string, fencingToken: number, sequence: number) {
    // The deadline must be read from the locked row, even after a lock-only wait.
    const result = await this.pool.query(`
      WITH locked AS MATERIALIZED (
        SELECT id, lease_expires_at
        FROM attempts
        WHERE id = $1
          AND fencing_token = $2
          AND state IN ('leased', 'running')
          AND heartbeat_seq < $3
        FOR UPDATE
      )
      UPDATE attempts AS a
      SET state = 'running',
          heartbeat_seq = $3,
          lease_expires_at = clock_timestamp() + (60 * interval '1 second')
      FROM locked
      WHERE a.id = locked.id
        AND locked.lease_expires_at > clock_timestamp()
      RETURNING a.id, a.job_id, a.state
    `, [attemptId, fencingToken, sequence]);
    if (!result.rowCount) throw new Error('FENCING_REJECTED_OR_STALE_HEARTBEAT');
    return result.rows[0];
  }

  async fail(attemptId: string, fencingToken: number, error: unknown) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('select id from attempts where id=$1 for update', [attemptId]);
      const row = (await client.query(`update attempts set state='failed',error_detail=$3,error_at=now()
        where id=$1 and fencing_token=$2 and state in ('leased','running')
          and lease_expires_at > clock_timestamp() returning job_id`, [attemptId, fencingToken, String(error).slice(0, 4000)])).rows[0];
      if (!row) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
      await client.query("update jobs set state=case when state='cancel_requested' then 'cancelled' else 'failed' end where id=$1", [row.job_id]);
      await client.query('COMMIT');
      return { attemptId, jobId: row.job_id, state:'failed', error: String(error) };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async routing(jobId: string) {
    const { rows } = await this.pool.query(`select j.state,j.adapter_id,j.required_capabilities,
      j.plan_json #>> '{workflowProfile,boundary,mode}' as mode,
      j.plan_json #>> '{workflowProfile,boundary,workbenchKind}' as kind,
      n.id as node_id,n.instance_id,n.capabilities #>> '{comfyInventory,backendId}' as backend_id,
      n.capabilities #>> '{comfyInventory,checkedAt}' as checked_at,
      case when status.reason='compatible' and exists (
        select from attempts a where a.node_id=n.id and a.state in ('leased','running','unknown')
      ) then 'busy' else status.reason end as reason,
      case when status.reason='missing_capabilities' and j.adapter_id='comfyui' then array(
        select c from jsonb_array_elements_text(j.required_capabilities #> '{comfyInventory,classes}') c
        where not ((n.capabilities #> '{comfyInventory,classes}') ? c) order by c
      ) else array[]::text[] end as missing_classes
      from jobs j left join nodes n on true
      cross join lateral director_route_status(j.adapter_id,j.required_capabilities,n.capabilities,n.status,n.heartbeat_at) status(reason)
      where j.id=$1 order by n.instance_id,n.id`, [jobId]);
    if (!rows.length) throw new Error('NOT_FOUND');
    const job = rows[0];
    const requirements = job.required_capabilities?.comfyInventory ?? {version:0,classes:[]};
    const classes: string[] = requirements.classes ?? [];
    const family = job.adapter_id === 'comfyui'
      ? (requirements.version === 1 ? job.kind ?? job.mode ?? 'Ref2VA' : 'unknown')
      : job.adapter_id;
    return {
      jobId, state: job.state, adapterId: job.adapter_id, family,
      requirements: {...requirements, classCount:classes.length},
      nodes: rows.filter(row => row.node_id).map(row => ({
        nodeId:row.node_id, instanceId:row.instance_id, backendId:row.backend_id, checkedAt:row.checked_at,
        reason:row.reason, missingClasses:row.missing_classes,
      })),
    };
  }

  async markUnknown(attemptId: string, fencingToken: number, error: unknown, externalRunId?: string) {
    // A valid backend ID (non-empty after trim, at most 512 chars) is persisted
    // byte-for-byte into attempts.external_run_id — never trimmed, never coerced.
    // Invalid or absent IDs are simply not written. The error_detail keeps the
    // existing compatible format computed exactly as before:
    // typeof externalRunId === 'string' ? externalRunId.trim() : '' — with no
    // 512-char limit (backward compatibility); the 512 bound constrains only the
    // ID column. The first/late unknown always writes error_detail and error_at
    // and moves the job to reconciling; a repeat of the same ID with a non-empty
    // error_detail is rejected as before, changing nothing.
    const validRunId = typeof externalRunId === 'string' && externalRunId.trim() && externalRunId.length <= 512 ? externalRunId : null;
    const runId = typeof externalRunId === 'string' ? externalRunId.trim() : '';
    const detail = [String(error).slice(0, 4000), runId ? `externalRunId=${runId}` : ''].filter(Boolean).join(' ');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Row lock first: concurrent markUnknown/receipt calls for the same attempt
      // serialize, so the null -> ID transition and conflict checks cannot interleave.
      await client.query('select id from attempts where id=$1 for update', [attemptId]);
      // Keep the backend-issued run ID with the uncertain attempt so manual
      // reconciliation can find the actual run instead of guessing. A stored ID
      // is never overwritten: only null -> ID or an exact repeat of the same ID
      // passes the column guard; a conflicting ID rejects the whole operation
      // before any state, error_detail or job change (transaction rollback).
      const row = (await client.query(`update attempts set state='unknown',error_detail=$3,error_at=now(),
        external_run_id=case when $4::text is null then external_run_id
          when external_run_id is null or external_run_id=$4 then $4
          else null end
        where id=$1 and fencing_token=$2 and (state in ('leased','running')
          or (state='unknown' and error_detail is null and $5::boolean))
          and ($4::text is null or external_run_id is null or external_run_id=$4) returning job_id`,
        // Late unknown after reconcileExpired accepts any non-empty trimmed ID:
        // the 512 bound constrains only external_run_id, never the late-unknown
        // acceptance gate (previously Boolean(runId)).
        [attemptId, fencingToken, detail, validRunId, Boolean(runId)])).rows[0];
      if (!row) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
      await client.query("update jobs set state='reconciling' where id=$1", [row.job_id]);
      await client.query('COMMIT');
      return { attemptId, jobId:row.job_id, state:'unknown' };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  // Persist the backend-issued run ID for an uncertain attempt. The receipt is
  // only accepted while the worker still holds a live lease under the same
  // fencing token: null -> non-empty ID once, or an idempotent repeat of the
  // very same ID. A different ID, wrong token, terminal state or expired lease
  // is rejected without overwriting anything. The value stays a plain string —
  // arbitrary backend IDs are preserved verbatim, never coerced to UUIDs. It is
  // not written to error_detail and does not touch state or heartbeat_seq.
  async recordExternalRunId(attemptId: string, fencingToken: number, externalRunId: unknown) {
    if (typeof externalRunId !== 'string') throw new Error('INVALID_EXTERNAL_RUN_ID');
    if (!externalRunId.trim() || externalRunId.length > 512) throw new Error('INVALID_EXTERNAL_RUN_ID');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Row lock first: concurrent receipts for the same attempt serialize, so
      // the null -> ID transition and idempotent repeats cannot interleave.
      await client.query('select id from attempts where id=$1 for update', [attemptId]);
      const row = (await client.query(`update attempts set external_run_id=$3
        where id=$1 and fencing_token=$2 and state in ('leased','running')
          and lease_expires_at > clock_timestamp()
          and (external_run_id is null or external_run_id=$3)
        returning job_id,external_run_id`, [attemptId, fencingToken, externalRunId])).rows[0];
      if (!row) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
      await client.query('COMMIT');
      return { attemptId, jobId: row.job_id, externalRunId: row.external_run_id };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async reconcileExpired() {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); const result = await client.query(`update attempts set state='unknown' where state in ('leased','running') and lease_expires_at < now() returning id,job_id`); if (result.rowCount) await client.query("update jobs set state='reconciling' where id = any($1::uuid[])", [result.rows.map((row) => row.job_id)]); await client.query('COMMIT'); return { reconciled: result.rowCount ?? 0, attempts: result.rows.map((row) => row.id) }; } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }

  async resolveUnknown(attemptId: string, decision: 'success' | 'failed', actor: string, manifest: unknown = {}) {
    if (!actor || !['success','failed'].includes(decision)) throw new Error('INVALID_RECONCILE_DECISION');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query("select job_id,state,external_run_id from attempts where id=$1 for update", [attemptId])).rows[0];
      if (!row || row.state !== 'unknown') throw new Error('INVALID_RECONCILE_STATE');
      const next = decision === 'success' ? 'succeeded' : 'failed';
      if (decision === 'success') {
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('RECONCILE_MANIFEST_REQUIRED');
        const candidate = manifest as Record<string, unknown>;
        // When the backend receipt was recorded for this attempt, manual success
        // must prove it reconciles that exact run: the manifest ID has to equal
        // the stored string byte-for-byte (no trim), checked before any manifest
        // or asset write and state change. Without a stored ID the legacy path
        // keeps accepting any non-empty trimmed ID.
        const storedRunId = typeof row.external_run_id === 'string' ? row.external_run_id : null;
        if (storedRunId !== null && candidate.externalRunId !== storedRunId) throw new Error('EXTERNAL_RUN_ID_MISMATCH');
        if (typeof candidate.externalRunId !== 'string' || !candidate.externalRunId.trim()) throw new Error('RECONCILE_EXTERNAL_RUN_ID_REQUIRED');
        if (!Array.isArray(candidate.outputs) || candidate.outputs.length === 0) throw new Error('RECONCILE_OUTPUTS_REQUIRED');
        const outputs = candidate.outputs.map((output) => {
          if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('RECONCILE_OUTPUT_INVALID');
          const item = output as Record<string, unknown>;
          if (typeof item.logicalName !== 'string' || !item.logicalName.trim() || typeof item.assetVersionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.assetVersionId) || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha256) || typeof item.mimeType !== 'string' || !item.mimeType.trim()) throw new Error('RECONCILE_OUTPUT_INVALID');
          return { logicalName:item.logicalName, assetVersionId:item.assetVersionId.toLowerCase(), sha256:item.sha256.toLowerCase(), mimeType:item.mimeType };
        });
        if (new Set(outputs.map((output) => output.logicalName)).size !== outputs.length || new Set(outputs.map((output) => output.assetVersionId)).size !== outputs.length) throw new Error('RECONCILE_OUTPUTS_DUPLICATE');
        const assets = await client.query('select id,sha256,mime_type from asset_versions where id = any($1::uuid[])', [outputs.map((output) => output.assetVersionId)]);
        const assetById = new Map(assets.rows.map((asset) => [asset.id, { sha256:asset.sha256, mimeType:asset.mime_type }]));
        if (assetById.size !== outputs.length || outputs.some((output) => { const asset = assetById.get(output.assetVersionId); return asset?.sha256 !== output.sha256 || asset?.mimeType !== output.mimeType; })) throw new Error('RECONCILE_OUTPUT_ASSET_MISMATCH');
        for (const output of outputs) {
          const existing = (await client.query('select asset_version_id from attempt_assets where attempt_id=$1 and logical_name=$2', [attemptId, output.logicalName])).rows[0];
          if (existing && existing.asset_version_id !== output.assetVersionId) throw new Error('RECONCILE_OUTPUT_ASSET_MISMATCH');
          if (!existing) await client.query('insert into attempt_assets(attempt_id,asset_version_id,logical_name) values($1,$2,$3)', [attemptId, output.assetVersionId, output.logicalName]);
        }
        // Stored receipt IDs are kept verbatim (never trimmed); legacy attempts
        // without a stored ID keep the existing trim behavior.
        const reconciledManifest = { externalRunId:storedRunId !== null ? candidate.externalRunId : candidate.externalRunId.trim(), reconciledBy:actor, outputs };
        const hash = manifestHash(reconciledManifest);
        await client.query('insert into attempt_manifests(attempt_id,manifest_hash,manifest) values($1,$2,$3)', [attemptId, hash, reconciledManifest]);
      }
      await client.query('update attempts set state=$2 where id=$1', [attemptId, next]);
      await client.query('update jobs set state=$2 where id=$1', [row.job_id, next]);
      await client.query('COMMIT');
      return { attemptId, jobId:row.job_id, state:next, actor };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async commit(attemptId: string, fencingToken: number, manifest: unknown) {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const job = await client.query(`select j.id from jobs j join attempts a on a.job_id=j.id
        where a.id=$1 and j.state in ('leased','running') for update of j`,[attemptId]);
      if (!job.rowCount) throw new Error('INVALID_STATE');
      await client.query('select id from attempts where id=$1 for update', [attemptId]);
      const r = await client.query(`update attempts set state='succeeded' where id=$1 and fencing_token=$2
        and state in ('leased','running') and lease_expires_at>clock_timestamp() returning job_id`, [attemptId,fencingToken]);
      if (!r.rowCount) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
      const linked = await client.query('select logical_name, asset_version_id from attempt_assets where attempt_id=$1', [attemptId]);
      const byName = new Map(linked.rows.map((row) => [row.logical_name, row.asset_version_id]));
      const candidate = manifest && typeof manifest === 'object' ? manifest as Record<string, unknown> : {};
      const outputs = Array.isArray(candidate.outputs) ? candidate.outputs.map((output) => {
        if (!output || typeof output !== 'object') return output;
        const item = output as Record<string, unknown>;
        const id = typeof item.logicalName === 'string' ? byName.get(item.logicalName) : undefined;
        return id ? { ...item, assetVersionId: id } : item;
      }) : undefined;
      const enrichedManifest = outputs ? { ...candidate, outputs } : manifest;
      const hash = manifestHash(enrichedManifest);
      await client.query('insert into attempt_manifests(attempt_id,manifest_hash,manifest) values($1,$2,$3)', [attemptId, hash, enrichedManifest]);
      await client.query("update jobs set state='succeeded' where id=$1",[r.rows[0].job_id]);
      await client.query('COMMIT');
      return { id:attemptId, jobId:r.rows[0].job_id, state:'succeeded', manifest: enrichedManifest, manifestHash:hash };
    } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }

  async getManifest(attemptId: string) {
    const result = await this.pool.query('select manifest_hash,manifest,created_at from attempt_manifests where attempt_id=$1', [attemptId]);
    return result.rows[0] ?? null;
  }

  async listAttempts(jobId: string) {
    const result = await this.pool.query(`select id,job_id,node_id,fencing_token,attempt_key,state,lease_expires_at,heartbeat_seq,error_detail,external_run_id,created_at,error_at
      from attempts where job_id=$1 order by created_at desc`, [jobId]);
    return result.rows;
  }

  async getTimeline(projectId: string) {
    const result = await this.pool.query(`select sc.id as scene_id, sc.title as scene_title, sc.position as scene_position,
      sh.id as shot_id, sh.title as shot_title, sh.position as shot_position, sh.plan_revision, sh.duration_seconds, sh.director_prompt, sh.prompt_revision, sh.source_metadata,
      coalesce(jsonb_agg(jsonb_build_object('id',av.id,'logicalName',aa.logical_name,'sha256',av.sha256,'mimeType',av.mime_type,'byteSize',av.byte_size,'storageKey',av.storage_key,'provenance',av.provenance,'asset_kind',av.asset_kind,'tags',av.tags) order by aa.logical_name) filter (where av.id is not null),'[]'::jsonb) as assets
      ,coalesce((select jsonb_agg(jsonb_build_object('id',rav.id,'logicalName',sra.logical_name,'sha256',rav.sha256,'mimeType',rav.mime_type,'asset_kind',rav.asset_kind,'tags',rav.tags,'mediaType',sra.media_type,'role',sra.role) order by sra.position) from shot_reference_assets sra join asset_versions rav on rav.id=sra.asset_version_id where sra.shot_id=sh.id),'[]'::jsonb) as shot_refs
      from scenes sc left join shots sh on sh.scene_id=sc.id left join attempt_assets aa on aa.attempt_id in (select a.id from attempts a join jobs j on j.id=a.job_id where j.shot_id=sh.id) left join asset_versions av on av.id=aa.asset_version_id
      where sc.project_id=$1 group by sc.id,sh.id order by sc.position,sh.position`, [projectId]);
    const scenes = new Map<string, { sceneId: string; title: string; position: number; shots: unknown[] }>();
    for (const row of result.rows) {
      let scene = scenes.get(row.scene_id);
      if (!scene) { scene = { sceneId: row.scene_id, title: row.scene_title, position: row.scene_position, shots: [] }; scenes.set(row.scene_id, scene); }
      if (row.shot_id) scene.shots.push({ shotId: row.shot_id, title: row.shot_title, position: row.shot_position, planRevision: row.plan_revision, durationSeconds: Number(row.duration_seconds), prompt: row.director_prompt ?? {}, promptRevision: row.prompt_revision, sourceMetadata: row.source_metadata ?? {}, references: row.shot_refs ?? [], assets: row.assets });
    }
    return [...scenes.values()].sort((a, b) => a.position - b.position);
  }

  async getAsset(assetVersionId: string) {
    const result = await this.pool.query('select id,storage_key,mime_type,byte_size,sha256,provenance,asset_kind,tags,created_at from asset_versions where id=$1', [assetVersionId]);
    return result.rows[0] ?? null;
  }
  async getAssetLineage(assetVersionId: string) {
    const row = (await this.pool.query('select id,provenance,asset_kind,tags,created_at from asset_versions where id=$1',[assetVersionId])).rows[0];
    if (!row) return null;
    const ids = Array.isArray(row.provenance?.derivedFromAssetVersionIds) ? row.provenance.derivedFromAssetVersionIds : [];
    const parents = ids.length ? (await this.pool.query('select id,sha256,mime_type,asset_kind,tags,created_at from asset_versions where id=any($1::uuid[])',[ids])).rows : [];
    return { assetVersionId: row.id, assetKind: row.asset_kind, tags: row.tags, createdAt: row.created_at, parents };
  }

  async listProjects() { return (await this.pool.query('select id,name,created_at from projects order by created_at desc')).rows; }
  async createDirectorSession(projectId?: string) {
    const id = randomUUID();
    return (await this.pool.query('insert into director_agent_sessions(id,project_id) values($1,$2) returning id,project_id,turns,version,created_at,updated_at', [id, projectId ?? null])).rows[0];
  }
  async getDirectorSession(id: string) {
    return (await this.pool.query('select id,project_id,turns,version,created_at,updated_at from director_agent_sessions where id=$1', [id])).rows[0] ?? null;
  }
  async appendDirectorSessionExchange(id: string, expectedVersion: number, userContent: string, assistantContent: string, provenance: unknown) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || userContent.length > 12000 || assistantContent.length > 12000) throw new Error('INVALID_AGENT_TURN');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query('select turns,version from director_agent_sessions where id=$1 for update', [id])).rows[0];
      if (!row) throw new Error('DIRECTOR_SESSION_NOT_FOUND');
      if (Number(row.version) !== expectedVersion) throw new Error('DIRECTOR_SESSION_VERSION_CONFLICT');
      const now = new Date().toISOString();
      const turns = [...row.turns, { role:'user', content:userContent, createdAt:now }, { role:'assistant', content:assistantContent, provenance, createdAt:now }].slice(-40);
      if (JSON.stringify(turns).length > 100_000) throw new Error('DIRECTOR_SESSION_LIMIT');
      const updated = await client.query('update director_agent_sessions set turns=$2,version=version+1,updated_at=now() where id=$1 returning id,project_id,turns,version,created_at,updated_at', [id, JSON.stringify(turns)]);
      await client.query('COMMIT'); return updated.rows[0];
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async createProject(name: string) {
    if (!name?.trim()) throw new Error('INVALID_PROJECT_NAME');
    const row = (await this.pool.query('insert into projects(id,name) values($1,$2) returning id,name,created_at',[randomUUID(),name.trim()])).rows[0];
    return row;
  }
  async createScene(projectId: string, title: string) {
    if (!title?.trim()) throw new Error('INVALID_SCENE_TITLE');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await client.query('select 1 from projects where id=$1',[projectId])).rowCount) throw new Error('PROJECT_NOT_FOUND');
      const position = Number((await client.query('select coalesce(max(position),0)+1 as next from scenes where project_id=$1',[projectId])).rows[0].next);
      const row = (await client.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,$4) returning id,project_id,title,position',[randomUUID(),projectId,title.trim(),position])).rows[0];
      await client.query('COMMIT'); return row;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  async reorderScenes(projectId: string, sceneIds: string[]) {
    if (!Array.isArray(sceneIds) || sceneIds.length < 1 || sceneIds.some((id) => typeof id !== 'string' || !id)) throw new Error('INVALID_SCENE_ORDER');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await client.query('select 1 from projects where id=$1', [projectId])).rowCount) throw new Error('PROJECT_NOT_FOUND');
      const rows = (await client.query('select id from scenes where project_id=$1 order by position', [projectId])).rows.map((row) => row.id as string);
      if (rows.length !== sceneIds.length || new Set(sceneIds).size !== sceneIds.length || rows.some((id) => !sceneIds.includes(id))) throw new Error('SCENE_ORDER_MISMATCH');
      await client.query('update scenes set position=position+$2 where project_id=$1', [projectId, rows.length + 1]);
      for (const [index, sceneId] of sceneIds.entries()) await client.query('update scenes set position=$2 where id=$1 and project_id=$3', [sceneId, index + 1, projectId]);
      await client.query('COMMIT');
      return (await client.query('select id,project_id,title,position from scenes where project_id=$1 order by position', [projectId])).rows;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  async createShot(sceneId: string, title: string, durationSeconds?: number) {
    if (!title?.trim()) throw new Error('INVALID_SHOT_TITLE');
    if (durationSeconds !== undefined && (!Number.isFinite(durationSeconds) || durationSeconds <= 0)) throw new Error('INVALID_SHOT_DURATION');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await client.query('select 1 from scenes where id=$1',[sceneId])).rowCount) throw new Error('SCENE_NOT_FOUND');
      const position = Number((await client.query('select coalesce(max(position),0)+1 as next from shots where scene_id=$1',[sceneId])).rows[0].next);
      const row = (await client.query('insert into shots(id,scene_id,title,position,duration_seconds) values($1,$2,$3,$4,$5) returning id,scene_id,title,position,duration_seconds,plan_revision',[randomUUID(),sceneId,title.trim(),position,durationSeconds ?? 5])).rows[0];
      await client.query('COMMIT'); return row;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  async importMiniMaxDirectorTimeline(sceneId: string, rawTimeline: unknown, assetVersionByMediaKey: Record<string, string>) {
    const timeline = parseMiniMaxDirectorTimeline(rawTimeline);
    if (!assetVersionByMediaKey || typeof assetVersionByMediaKey !== 'object' || Array.isArray(assetVersionByMediaKey)) throw new Error('INVALID_ASSET_VERSION_MAPPING');
    const sceneInfo = (await this.pool.query('select sc.id,sc.title,sc.project_id,p.name as project_title from scenes sc join projects p on p.id=sc.project_id where sc.id=$1', [sceneId])).rows[0];
    if (!sceneInfo) throw new Error('SCENE_NOT_FOUND');
    const proposal = buildMiniMaxDirectorDesignProposal(timeline, {
      projectId: sceneInfo.project_id, projectTitle: sceneInfo.project_title,
      sceneId: sceneInfo.id, sceneTitle: sceneInfo.title, assetVersionByMediaKey,
    });
    if (!proposal.readyForReview) throw new Error(`AIMIXER_REFERENCES_UNRESOLVED:${proposal.unresolvedReferences.length}`);
    const sourceDigest = createHash('sha256').update(canonicalJson(timeline.source)).digest('hex');
    const sortedMapping = Object.fromEntries(Object.entries(assetVersionByMediaKey).sort(([a], [b]) => a.localeCompare(b)));
    const mappingDigest = createHash('sha256').update(canonicalJson(sortedMapping)).digest('hex');
    const referencedMedia = timeline.media.filter((media) => media.storageType === 'input');
    const assetIds = [...new Set(referencedMedia.map((media) => assetVersionByMediaKey[minimaxDirectorMediaKey(media)]))];
    if (assetIds.some((id) => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) throw new Error('INVALID_ASSET_VERSION_MAPPING');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await client.query('select id from scenes where id=$1 for update', [sceneId])).rowCount) throw new Error('SCENE_NOT_FOUND');
      const prior = (await client.query('select id,mapping_digest from shot_import_batches where scene_id=$1 and source_type=$2 and source_digest=$3 for update', [sceneId, timeline.schemaVersion, sourceDigest])).rows[0];
      if (prior) {
        if (prior.mapping_digest !== mappingDigest) throw new Error('AIMIXER_IMPORT_MAPPING_CONFLICT');
        const rows = await client.query(`select id,title,position,duration_seconds,source_segment_id,source_metadata,director_prompt
          from shots where import_batch_id=$1 order by position`, [prior.id]);
        await client.query('COMMIT');
        return { batchId: prior.id, sourceDigest, replayed: true, shots: rows.rows };
      }
      const assets = await client.query('select id,mime_type from asset_versions where id=any($1::uuid[])', [assetIds]);
      if (assets.rowCount !== assetIds.length) throw new Error('REFERENCE_ASSET_NOT_FOUND');
      const mimeById = new Map(assets.rows.map((row: any) => [String(row.id), String(row.mime_type)]));
      for (const media of referencedMedia) {
        const assetId = assetVersionByMediaKey[minimaxDirectorMediaKey(media)];
        const mime = mimeById.get(assetId) ?? '';
        if (media.kind === 'image' ? !mime.startsWith('image/') : media.kind === 'video' ? !mime.startsWith('video/') : !mime.startsWith('audio/')) throw new Error('REFERENCE_MIME_MISMATCH');
      }
      const batchId = randomUUID();
      await client.query('insert into shot_import_batches(id,scene_id,source_type,source_digest,mapping_digest) values($1,$2,$3,$4,$5)', [batchId, sceneId, timeline.schemaVersion, sourceDigest, mappingDigest]);
      const position = Number((await client.query('select coalesce(max(position),0) as current from shots where scene_id=$1', [sceneId])).rows[0].current);
      const imported = [];
      for (const [index, segment] of timeline.segments.entries()) {
        const proposalShot = proposal.document.scenes[0].shots[index];
        const sourceMetadata = {
          ...proposalShot.sourceMetadata,
          startSeconds: segment.startFrame / timeline.fps,
          frameCount: segment.frameCount,
          fps: timeline.fps,
          width: timeline.width,
          height: timeline.height,
          refMaxSize: timeline.refMaxSize,
          globalPrompt: timeline.globalPrompt,
          negativePrompt: segment.negativePrompt,
        };
        const prompt = [timeline.globalPrompt.trim(), segment.prompt.trim()].filter(Boolean).join('\n\n');
        const directorPrompt = { prompt, sound: '', music: 'N/A', transition: '', taskType: segment.taskType, continuityFromPrevious: segment.continuityFromPrevious };
        const shotId = randomUUID();
        const row = (await client.query(`insert into shots(id,scene_id,title,position,duration_seconds,director_prompt,import_batch_id,source_segment_id,source_metadata)
          values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id,title,position,duration_seconds,source_segment_id,source_metadata,director_prompt`,
        [shotId, sceneId, proposalShot.title, position + index + 1, segment.durationSeconds, directorPrompt, batchId, segment.id, sourceMetadata])).rows[0];
        const segmentRefs = referencedMedia.filter((media) => media.scopes.includes('global') || media.segmentIds.includes(segment.id));
        for (const [refPosition, media] of segmentRefs.entries()) {
          const mediaType = media.kind;
          const role = media.role;
          await client.query(`insert into shot_reference_assets(shot_id,asset_version_id,position,logical_name,media_type,role)
            values($1,$2,$3,$4,$5,$6)`, [shotId, assetVersionByMediaKey[minimaxDirectorMediaKey(media)], refPosition, media.fileName, mediaType, role]);
        }
        imported.push(row);
      }
      await client.query('COMMIT');
      return { batchId, sourceDigest, replayed: false, shots: imported };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async renameProject(id: string, name: string) { if (!name?.trim()) throw new Error('INVALID_PROJECT_NAME'); const r=await this.pool.query('update projects set name=$2 where id=$1 returning id,name,created_at',[id,name.trim()]); if(!r.rowCount) throw new Error('PROJECT_NOT_FOUND'); return r.rows[0]; }
  async renameScene(id: string, title: string) { if (!title?.trim()) throw new Error('INVALID_SCENE_TITLE'); const r=await this.pool.query('update scenes set title=$2 where id=$1 returning id,project_id,title,position',[id,title.trim()]); if(!r.rowCount) throw new Error('SCENE_NOT_FOUND'); return r.rows[0]; }
  async renameShot(id: string, title: string, durationSeconds?: number) { if (!title?.trim()) throw new Error('INVALID_SHOT_TITLE'); if (durationSeconds !== undefined && (!Number.isFinite(durationSeconds) || durationSeconds <= 0)) throw new Error('INVALID_SHOT_DURATION'); const r=await this.pool.query('update shots set title=$2,duration_seconds=coalesce($3,duration_seconds),plan_revision=plan_revision+1 where id=$1 returning id,scene_id,title,position,duration_seconds,plan_revision',[id,title.trim(),durationSeconds ?? null]); if(!r.rowCount) throw new Error('SHOT_NOT_FOUND'); return r.rows[0]; }
  async saveShotPrompt(id: string, prompt: Record<string, unknown>) { if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) throw new Error('INVALID_SHOT_PROMPT'); const normalized = { ...prompt, ...(prompt.eventPlan === null ? {} : prompt.eventPlan !== undefined ? { eventPlan: normalizeH3EventPlan(prompt.eventPlan) } : {}) }; if (prompt.eventPlan === null) delete normalized.eventPlan; const r=await this.pool.query('update shots set director_prompt=$2,prompt_revision=prompt_revision+1,plan_revision=plan_revision+1 where id=$1 returning id,prompt_revision,plan_revision,director_prompt',[id,normalized]); if(!r.rowCount) throw new Error('SHOT_NOT_FOUND'); return r.rows[0]; }
  async saveShotMontageMetadata(id: string, metadata: MontageShotMetadata) {
    const normalized = normalizeMontageShotMetadata(metadata) ?? {};
    const r = await this.pool.query(`update shots
      set source_metadata = coalesce(source_metadata,'{}'::jsonb) || jsonb_build_object('directing', (case when jsonb_typeof(source_metadata->'directing')='object' then source_metadata->'directing' else '{}'::jsonb end) || jsonb_build_object('montage',$2::jsonb)),
          plan_revision=plan_revision+1
      where id=$1 returning id,plan_revision,source_metadata`, [id, JSON.stringify(normalized)]);
    if (!r.rowCount) throw new Error('SHOT_NOT_FOUND');
    return r.rows[0];
  }
  async reorderShots(sceneId: string, shotIds: string[]) {
    if (!Array.isArray(shotIds) || shotIds.length < 1 || shotIds.some((id) => typeof id !== 'string' || !id)) throw new Error('INVALID_SHOT_ORDER');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!(await client.query('select 1 from scenes where id=$1', [sceneId])).rowCount) throw new Error('SCENE_NOT_FOUND');
      const rows = (await client.query('select id from shots where scene_id=$1 order by position', [sceneId])).rows.map((row) => row.id as string);
      if (rows.length !== shotIds.length || new Set(shotIds).size !== shotIds.length || rows.some((id) => !shotIds.includes(id))) throw new Error('SHOT_ORDER_MISMATCH');
      await client.query('update shots set position=position+$2 where scene_id=$1', [sceneId, rows.length + 1]);
      for (const [index, shotId] of shotIds.entries()) await client.query('update shots set position=$2 where id=$1 and scene_id=$3', [shotId, index + 1, sceneId]);
      await client.query('COMMIT');
      return (await client.query('select id,scene_id,title,position,plan_revision,duration_seconds from shots where scene_id=$1 order by position', [sceneId])).rows;
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  async listJobs(state?: string) { return (await this.pool.query(`select j.plan_json->'imageExecution' as image_execution,
      j.plan_json #>> '{workflowProfile,boundary,workbenchKind}' as workbench_kind,j.id,j.state,j.plan_hash,j.adapter_id,j.created_at,j.shot_id,sc.project_id,sh.title as shot_title,sc.title as scene_title,p.name as project_name,a.id as attempt_id,a.state as attempt_state,a.lease_expires_at,a.heartbeat_seq,a.error_detail from jobs j join shots sh on sh.id=j.shot_id join scenes sc on sc.id=sh.scene_id join projects p on p.id=sc.project_id left join lateral (select id,state,lease_expires_at,heartbeat_seq,error_detail from attempts where job_id=j.id order by created_at desc limit 1) a on true ${state ? 'where j.state=$1' : ''} order by j.created_at desc limit 100`, state ? [state] : [])).rows; }
  async getProject(projectId: string) {
    const project = (await this.pool.query('select id,name,created_at from projects where id=$1',[projectId])).rows[0]; if (!project) return null;
    const timeline = await this.getTimeline(projectId);
    const jobs = (await this.pool.query(`select j.id,j.state,j.plan_hash,j.adapter_id,j.created_at,j.cancel_requested_at,sh.id as shot_id,sh.title as shot_title,sc.id as scene_id,sc.title as scene_title,a.id as attempt_id,a.state as attempt_state,a.error_detail from jobs j join shots sh on sh.id=j.shot_id join scenes sc on sc.id=sh.scene_id left join lateral (select id,state,error_detail from attempts where job_id=j.id order by created_at desc limit 1) a on true where sc.project_id=$1 order by j.created_at desc`,[projectId])).rows;
    const assets = (await this.pool.query(`select av.id,av.sha256,av.byte_size,av.mime_type,av.storage_key,av.provenance,av.asset_kind,av.tags,av.created_at,pa.role,pa.logical_name,pa.linked_by,pa.linked_at
      from project_assets pa join asset_versions av on av.id=pa.asset_version_id where pa.project_id=$1 order by pa.linked_at`,[projectId])).rows;
    return { ...project, scenes: timeline, jobs, assets };
  }
  async getJobResult(jobId: string) {
    const result = await this.pool.query(`select a.id as attempt_id,a.state as attempt_state,a.error_detail,a.external_run_id,m.manifest_hash,m.manifest,so.asset_version_id as selected_asset_version_id,so.selected_by,so.selected_at,
      coalesce(jsonb_agg(jsonb_build_object('id',av.id,'logicalName',aa.logical_name,'sha256',av.sha256,'mimeType',av.mime_type,'byteSize',av.byte_size,'storageKey',av.storage_key,'provenance',av.provenance,'asset_kind',av.asset_kind,'tags',av.tags,'selectable',${selectableOutputExists('a.job_id', 'av.id')}) order by aa.logical_name) filter (where av.id is not null),'[]'::jsonb) as assets
      from attempts a left join attempt_manifests m on m.attempt_id=a.id left join job_selected_outputs so on so.job_id=a.job_id left join attempt_assets aa on aa.attempt_id=a.id left join asset_versions av on av.id=aa.asset_version_id
      where a.job_id=$1 group by a.id,m.manifest_hash,m.manifest,so.asset_version_id,so.selected_by,so.selected_at order by a.created_at desc limit 1`, [jobId]);
    return result.rows[0] ? { ...result.rows[0], job_id: jobId } : null;
  }
  async selectJobOutput(jobId: string, assetVersionId: string, actor: string) { if (!actor) throw new Error('INVALID_ACTOR'); const result=await this.pool.query(`insert into job_selected_outputs(job_id,asset_version_id,selected_by) select $1,$2,$3 where ${selectableOutputExists('$1', '$2')} on conflict(job_id) do update set asset_version_id=excluded.asset_version_id,selected_by=excluded.selected_by,selected_at=now() returning job_id,asset_version_id,selected_by,selected_at`,[jobId,assetVersionId,actor]); if (!result.rowCount) throw new Error('ASSET_NOT_LINKED_TO_JOB'); return result.rows[0]; }
  async listAssets(projectId?: string) {
    const query = projectId ? `select av.id,av.sha256,av.byte_size,av.mime_type,av.storage_key,av.provenance,av.asset_kind,av.tags,av.created_at from asset_versions av where av.id in (
      select aa.asset_version_id from attempt_assets aa join attempts a on a.id=aa.attempt_id join jobs j on j.id=a.job_id join shots sh on sh.id=j.shot_id join scenes sc on sc.id=sh.scene_id where sc.project_id=$1
      union select sra.asset_version_id from shot_reference_assets sra join shots sh on sh.id=sra.shot_id join scenes sc on sc.id=sh.scene_id where sc.project_id=$1
      union select pa.asset_version_id from project_assets pa where pa.project_id=$1
    ) order by av.created_at desc` : 'select id,sha256,byte_size,mime_type,storage_key,provenance,asset_kind,tags,created_at from asset_versions order by created_at desc';
    return (await this.pool.query(query, projectId ? [projectId] : [])).rows;
  }
  async attachProjectAsset(projectId: string, assetVersionId: string, role: string, logicalName: string, actor: string) {
    if (!actor?.trim() || !logicalName?.trim()) throw new Error('INVALID_PROJECT_ASSET_METADATA');
    if (!['master_audio','reference','source_video','deliverable'].includes(role)) throw new Error('INVALID_PROJECT_ASSET_ROLE');
    const project = await this.pool.query('select 1 from projects where id=$1',[projectId]);
    if (!project.rowCount) throw new Error('PROJECT_NOT_FOUND');
    const asset = await this.pool.query('select mime_type from asset_versions where id=$1',[assetVersionId]);
    if (!asset.rowCount) throw new Error('ASSET_NOT_FOUND');
    const mimeType = String(asset.rows[0].mime_type ?? '');
    if (role === 'master_audio' && !mimeType.startsWith('audio/')) throw new Error('PROJECT_ASSET_MIME_MISMATCH');
    if (role === 'source_video' && !mimeType.startsWith('video/')) throw new Error('PROJECT_ASSET_MIME_MISMATCH');
    const result = await this.pool.query(`insert into project_assets(project_id,asset_version_id,role,logical_name,linked_by)
      values($1,$2,$3,$4,$5) on conflict(project_id,asset_version_id) do update set role=excluded.role,logical_name=excluded.logical_name,linked_by=excluded.linked_by,linked_at=now()
      returning project_id,asset_version_id,role,logical_name,linked_by,linked_at`,[projectId,assetVersionId,role,logicalName.trim(),actor.trim()]);
    return result.rows[0];
  }
  async saveWorkflowProfile(profile: H3WorkflowProfile) { const client=await this.pool.connect(); try { await client.query('BEGIN'); const bindings=profile.referenceBindings ?? {}; const result=await client.query(`insert into workflow_profiles(id,name,graph,graph_hash,boundary,reference_bindings,active) values($1,$2,$3,$4,$5,$6,false) on conflict(id) do update set name=excluded.name,graph=excluded.graph,graph_hash=excluded.graph_hash,boundary=excluded.boundary,reference_bindings=excluded.reference_bindings,active=false returning id,name,graph_hash,boundary,reference_bindings,created_at,active`,[profile.id,profile.name,profile.graph,profile.graphHash,profile.boundary,bindings]); const next=await client.query('select coalesce(max(revision),0)+1 as revision from workflow_profile_revisions where profile_id=$1',[profile.id]); await client.query('insert into workflow_profile_revisions(profile_id,revision,graph,graph_hash,boundary,reference_bindings) values($1,$2,$3,$4,$5,$6)',[profile.id,next.rows[0].revision,profile.graph,profile.graphHash,profile.boundary,bindings]); await client.query('COMMIT'); return {...result.rows[0],revision:Number(next.rows[0].revision),model_stack:profile.modelStack}; } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); } }
  async saveWorkbenchProfile(profile: { id: string; name: string; kind: string; graph: Record<string, unknown>; graphHash: string; boundary: Record<string, unknown>; referenceBindings?: Record<string, unknown> }) {
    const client=await this.pool.connect(); try { await client.query('BEGIN'); const bindings={ workbenchKind: profile.kind, ...(profile.referenceBindings ?? {}) }; const result=await client.query(`insert into workflow_profiles(id,name,graph,graph_hash,boundary,reference_bindings,active) values($1,$2,$3,$4,$5,$6,false) on conflict(id) do update set name=excluded.name,graph=excluded.graph,graph_hash=excluded.graph_hash,boundary=excluded.boundary,reference_bindings=excluded.reference_bindings,active=false returning id,name,graph_hash,boundary,reference_bindings,created_at,active`,[profile.id,profile.name,profile.graph,profile.graphHash,profile.boundary,bindings]); const next=await client.query('select coalesce(max(revision),0)+1 as revision from workflow_profile_revisions where profile_id=$1',[profile.id]); await client.query('insert into workflow_profile_revisions(profile_id,revision,graph,graph_hash,boundary,reference_bindings) values($1,$2,$3,$4,$5,$6)',[profile.id,next.rows[0].revision,profile.graph,profile.graphHash,profile.boundary,bindings]); await client.query('COMMIT'); return {...result.rows[0],revision:Number(next.rows[0].revision)}; } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  private profileReadModel(row: any) {
    try { const derived=createH3WorkflowProfile(row.id,row.name,row.graph,row.reference_bindings ?? undefined); return { ...row, quality_hint: derived.qualityHint, sampling_steps: derived.samplingSteps, loras: derived.loras, model_stack: derived.modelStack }; }
    catch { return row; }
  }
  async listWorkflowProfiles() { return (await this.pool.query('select id,name,graph,graph_hash,boundary,reference_bindings,created_at,active,(select max(revision) from workflow_profile_revisions r where r.profile_id=workflow_profiles.id) as revision from workflow_profiles where active=true order by created_at desc')).rows.map((row) => this.profileReadModel(row)); }
  async listWorkflowProfileCatalog() { return (await this.pool.query('select id,name,graph,graph_hash,boundary,reference_bindings,created_at,active,(select max(revision) from workflow_profile_revisions r where r.profile_id=workflow_profiles.id) as revision from workflow_profiles order by active desc,created_at desc')).rows.map((row) => { const profile=this.profileReadModel(row); delete profile.graph; return profile; }); }
  async getWorkflowProfile(id: string) { const row=(await this.pool.query('select id,name,graph,graph_hash,boundary,reference_bindings,created_at,active from workflow_profiles where id=$1',[id])).rows[0]; return row ? this.profileReadModel(row) : null; }
  async activateWorkflowProfile(id: string) { const result=await this.pool.query('update workflow_profiles set active=true where id=$1 returning id,name,graph_hash,boundary,created_at,active',[id]); return result.rows[0] ?? null; }
  async listWorkflowProfileRevisions(id: string) { return (await this.pool.query('select profile_id,revision,graph,graph_hash,boundary,reference_bindings,created_at from workflow_profile_revisions where profile_id=$1 order by revision desc',[id])).rows; }
  async activateWorkflowProfileRevision(id: string, revision: number) { const client=await this.pool.connect(); try { await client.query('BEGIN'); const revisionResult=await client.query('select graph,graph_hash,boundary,reference_bindings from workflow_profile_revisions where profile_id=$1 and revision=$2',[id,revision]); if (!revisionResult.rowCount) { await client.query('ROLLBACK'); return null; } const row=revisionResult.rows[0]; const result=await client.query('update workflow_profiles set graph=$2,graph_hash=$3,boundary=$4,reference_bindings=$5,active=true where id=$1 returning id,name,graph_hash,boundary,reference_bindings,created_at,active',[id,row.graph,row.graph_hash,row.boundary,row.reference_bindings]); await client.query('COMMIT'); return result.rows[0] ?? null; } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); } }

  async uploadAsset(attemptId: string, fencingToken: number, logicalName: string, bytes: Uint8Array, sha256: string, mimeType: string, storage: AssetStorage) {
    if (!logicalName || logicalName.length > 200 || logicalName.includes('/')) throw new Error('INVALID_LOGICAL_NAME');
    const stagingKey = await storage.beginStaging(attemptId);
    try { await (storage as AssetStorage & { writeStaging(key: string, bytes: Uint8Array): Promise<void> }).writeStaging(stagingKey, bytes); } catch (error) { await storage.discardStaging?.(stagingKey); throw error; }
    let blob; try { blob = await storage.commitStaging(stagingKey, sha256, mimeType); } catch (error) { await storage.discardStaging?.(stagingKey); throw error; }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const attempt = (await client.query(`select a.state,
        j.plan_json #>> '{workflowProfile,boundary,workbenchKind}' as workbench,
        j.plan_json -> 'references' as refs
        from attempts a join jobs j on j.id=a.job_id
        where a.id=$1 and a.fencing_token=$2 and a.lease_expires_at > clock_timestamp() for update of a`, [attemptId, fencingToken])).rows[0];
      if (!attempt || !['leased','running'].includes(attempt.state)) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
      const isLayout = attempt.workbench === 'layout' && blob.mimeType.startsWith('image/');
      const provenance = { attemptId, fencingToken, logicalName, ...(isLayout ? {
        derivedFromAssetVersionIds: (Array.isArray(attempt.refs) ? attempt.refs : [])
          .filter((ref: { type?: string; assetVersionId?: string }) =>
            typeof ref?.assetVersionId === 'string' && (ref.type ?? 'image') === 'image')
          .map((ref: { assetVersionId: string }) => ref.assetVersionId),
      } : {}) };
      const asset = (await client.query(`insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance,asset_kind)
        values($1,$2,$3,$4,$5,$6,$7)
        on conflict(sha256) do update set sha256=excluded.sha256 returning id,sha256,byte_size,mime_type,storage_key`,
        [randomUUID(), blob.sha256, blob.byteSize, blob.mimeType, blob.storageKey, provenance, isLayout ? 'layout' : 'reference'])).rows[0];
      await client.query('insert into attempt_assets(attempt_id,asset_version_id,logical_name) values($1,$2,$3)', [attemptId, asset.id, logicalName]);
      await client.query('COMMIT');
      return { assetVersionId: asset.id, logicalName, ...blob };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async recoverCasAsset(logicalName: string, sha256: string, mimeType: string, actor: string, storage: AssetStorage, maxBytes: number) {
    if (typeof logicalName !== 'string' || !logicalName.trim() || logicalName.length > 200 || logicalName.includes('/') ||
        typeof actor !== 'string' || !actor.trim() || typeof mimeType !== 'string' || !mimeType.trim() ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('INVALID_INPUT');

    const storageKey = `cas/${sha256.slice(0, 2)}/${sha256}`;
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await storage.openRead(storageKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('ASSET_BLOB_MISSING');
      throw error;
    }
    const reader = stream.getReader();
    const digest = createHash('sha256');
    let byteSize = 0;
    let complete = false;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) { complete = true; break; }
        byteSize += chunk.value.byteLength;
        if (byteSize > maxBytes) throw new Error('ASSET_OUTPUT_TOO_LARGE');
        digest.update(chunk.value);
      }
    } finally {
      if (!complete) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (digest.digest('hex') !== sha256) throw new Error('ASSET_BLOB_HASH_MISMATCH');

    const result = await this.pool.query(`insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance)
      values($1,$2,$3,$4,$5,$6)
      on conflict(sha256) do update set sha256=excluded.sha256
      returning id,sha256,byte_size,mime_type,storage_key`,
    [randomUUID(), sha256, byteSize, mimeType, storageKey, { actor, logicalName, source:'operator-cas-recovery' }]);
    const asset = result.rows[0];
    return { assetVersionId: asset.id, logicalName, sha256: asset.sha256, byteSize: Number(asset.byte_size), mimeType: asset.mime_type, storageKey: asset.storage_key };
  }

  async importAsset(logicalName: string, bytes: Uint8Array, sha256: string, mimeType: string, actor: string, storage: AssetStorage, assetKind = 'reference', tags: string[] = [], derivedFromAssetVersionIds: string[] = []) {
    if (!logicalName || logicalName.length > 200 || logicalName.includes('/') || !actor) throw new Error('INVALID_ASSET_IMPORT');
    if (!['actor','scene','prop','audio','layout','reference','video','other'].includes(assetKind) || tags.some((tag) => typeof tag !== 'string' || tag.length > 40) || derivedFromAssetVersionIds.some((id) => typeof id !== 'string')) throw new Error('INVALID_ASSET_METADATA');
    if (derivedFromAssetVersionIds.length) { const found = await this.pool.query('select id from asset_versions where id = any($1::uuid[])', [derivedFromAssetVersionIds]); if (found.rowCount !== new Set(derivedFromAssetVersionIds).size) throw new Error('LINEAGE_PARENT_NOT_FOUND'); }
    const stagingKey = await storage.beginStaging(`import-${randomUUID()}`);
    try { await (storage as AssetStorage & { writeStaging(key: string, bytes: Uint8Array): Promise<void> }).writeStaging(stagingKey, bytes); } catch (error) { await storage.discardStaging?.(stagingKey); throw error; }
    let blob; try { blob = await storage.commitStaging(stagingKey, sha256, mimeType); } catch (error) { await storage.discardStaging?.(stagingKey); throw error; }
    const result = await this.pool.query(`insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance,asset_kind,tags) values($1,$2,$3,$4,$5,$6,$7,$8)
      on conflict(sha256) do update set sha256=excluded.sha256 returning id,sha256,byte_size,mime_type,storage_key`, [randomUUID(), blob.sha256, blob.byteSize, blob.mimeType, blob.storageKey, { actor, logicalName, source:'operator-import', assetKind, tags, derivedFromAssetVersionIds }, assetKind, JSON.stringify(tags)]);
    return { assetVersionId: result.rows[0].id, logicalName, ...blob };
  }

  // Claim-gate control (migrations 027/028): singleton public.director_claim_gate(id=1)
  // plus append-only audit log public.director_claim_gate_events. The gate only blocks
  // NEW attempt inserts via the BEFORE INSERT trigger; it never touches jobs/node/attempt
  // rows and never waits for running work. These two methods are the sole programmatic
  // write path: a short transaction, idempotent by requestId (event id = requestId),
  // serialized by SELECT ... FOR UPDATE on the singleton row. actor is stored as the
  // original label (not an identity credential); validation runs before any query so
  // invalid input never opens a transaction or changes gate/events. All statements run
  // through the dedicated operator pool — never the runtime pool; without it both
  // methods fail closed with GATE_OPERATOR_UNCONFIGURED before any query.
  async getClaimGate(): Promise<{ paused: boolean }> {
    if (!this.operatorPool) throw new Error('GATE_OPERATOR_UNCONFIGURED');
    return withCheckedGate(this.pool, this.operatorPool, async (client) => {
      const result = await client.query('select paused from public.director_claim_gate where id=1');
      if (!result.rowCount) throw new Error('CLAIM_GATE_MISSING');
      return { paused: Boolean(result.rows[0].paused) };
    });
  }

  async setClaimGate(input: { paused: boolean; actor: string; requestId: string }): Promise<{ paused: boolean; replayed: boolean; requestId: string }> {
    // Strict validation BEFORE any query: paused must be exactly boolean, actor a
    // non-empty trimmed string of at most 128 chars (same bound as the events-table
    // check constraint), requestId a canonical UUID. The stored actor is the original
    // label — never trimmed, never coerced. Invalid input -> INVALID_CLAIM_GATE_REQUEST
    // with no transaction and no gate/event change.
    if (!input || typeof input !== 'object') throw new Error('INVALID_CLAIM_GATE_REQUEST');
    const { paused, actor, requestId } = input as { paused?: unknown; actor?: unknown; requestId?: unknown };
    if (typeof paused !== 'boolean') throw new Error('INVALID_CLAIM_GATE_REQUEST');
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 128) throw new Error('INVALID_CLAIM_GATE_REQUEST');
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('INVALID_CLAIM_GATE_REQUEST');
    if (!this.operatorPool) throw new Error('GATE_OPERATOR_UNCONFIGURED');

    return withCheckedGate(this.pool, this.operatorPool, async (client) => {
      // Serialize concurrent toggles on the singleton row; a missing gate row is a
      // system fault -> CLAIM_GATE_MISSING, nothing changes.
      const gate = await client.query('select paused from public.director_claim_gate where id=1 for update');
      if (!gate.rowCount) throw new Error('CLAIM_GATE_MISSING');

      // Idempotency by event id: a repeat of the very same requestId with identical
      // content updates/inserts nothing and returns the CURRENT gate state (which may
      // have changed after the original call) + replayed:true. A different paused or
      // actor under the same requestId -> IDEMPOTENCY_CONFLICT, nothing changes.
      const event = await client.query('select paused, actor from public.director_claim_gate_events where id=$1', [requestId]);
      if (event.rowCount) {
        const prior = event.rows[0];
        if (prior.paused !== paused || prior.actor !== actor) throw new Error('IDEMPOTENCY_CONFLICT');
        // Early replay: return current gate state, outer wrapper will COMMIT
        return { paused: Boolean(gate.rows[0].paused), replayed: true, requestId };
      }

      // Gate UPDATE and event INSERT commit together in this one short transaction;
      // any error rolls both back. No jobs/node/attempt rows are touched.
      await client.query('update public.director_claim_gate set paused=$1 where id=1', [paused]);
      await client.query('insert into public.director_claim_gate_events(id,paused,actor) values($1,$2,$3)', [requestId, paused, actor]);

      // Normal path: return new state, outer wrapper will COMMIT
      return { paused, replayed: false, requestId };
    });
  }

  // Intake-gate control (migration 029): singleton public.director_intake_gate(id=1)
  // plus append-only audit log public.director_intake_gate_events. The gate blocks
  // NEW inserts into jobs/approvals and queue transitions via BEFORE triggers; it never
  // touches jobs/approval rows itself and never waits for running work. These two methods
  // are one programmatic write path: a short transaction, idempotent by requestId
  // (event id = requestId), serialized by SELECT ... FOR UPDATE on the singleton row.
  // actor is stored as the original label (not an identity credential); validation runs
  // before any query so invalid input never opens a transaction or changes gate/events.
  // All statements run through the dedicated operator pool — never the runtime pool;
  // without it both methods fail closed with GATE_OPERATOR_UNCONFIGURED before any query.
  async getIntakeGate(): Promise<{ paused: boolean }> {
    if (!this.operatorPool) throw new Error('GATE_OPERATOR_UNCONFIGURED');
    return withCheckedGate(this.pool, this.operatorPool, async (client) => {
      const result = await client.query('select paused from public.director_intake_gate where id=1');
      if (!result.rowCount) throw new Error('INTAKE_GATE_MISSING');
      return { paused: Boolean(result.rows[0].paused) };
    });
  }

  async setIntakeGate(input: { paused: boolean; actor: string; requestId: string }): Promise<{ paused: boolean; replayed: boolean; requestId: string }> {
    // Strict validation BEFORE any query: paused must be exactly boolean, actor a
    // non-empty trimmed string of at most 128 chars (same bound as the events-table
    // check constraint), requestId a canonical UUID. The stored actor is the original
    // label — never trimmed, never coerced. Invalid input -> INVALID_INTAKE_GATE_REQUEST
    // with no transaction and no gate/event change.
    if (!input || typeof input !== 'object') throw new Error('INVALID_INTAKE_GATE_REQUEST');
    const { paused, actor, requestId } = input as { paused?: unknown; actor?: unknown; requestId?: unknown };
    if (typeof paused !== 'boolean') throw new Error('INVALID_INTAKE_GATE_REQUEST');
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 128) throw new Error('INVALID_INTAKE_GATE_REQUEST');
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) throw new Error('INVALID_INTAKE_GATE_REQUEST');
    if (!this.operatorPool) throw new Error('GATE_OPERATOR_UNCONFIGURED');

    return withCheckedGate(this.pool, this.operatorPool, async (client) => {
      // Serialize concurrent toggles on the singleton row; a missing gate row is a
      // system fault -> INTAKE_GATE_MISSING, nothing changes. Only the intake gate
      // row is locked — no jobs/approvals rows are touched or blocked.
      const gate = await client.query('select paused from public.director_intake_gate where id=1 for update');
      if (!gate.rowCount) throw new Error('INTAKE_GATE_MISSING');

      // Idempotency by event id: a repeat of the very same requestId with identical
      // content updates/inserts nothing and returns the CURRENT gate state (which may
      // have changed after the original call) + replayed:true. A different paused or
      // actor under the same requestId -> IDEMPOTENCY_CONFLICT, nothing changes.
      const event = await client.query('select paused, actor from public.director_intake_gate_events where id=$1', [requestId]);
      if (event.rowCount) {
        const prior = event.rows[0];
        if (prior.paused !== paused || prior.actor !== actor) throw new Error('IDEMPOTENCY_CONFLICT');
        // Early replay: return current gate state, outer wrapper will COMMIT
        return { paused: Boolean(gate.rows[0].paused), replayed: true, requestId };
      }

      // Gate UPDATE and event INSERT commit together in this one short transaction;
      // any error rolls both back. No jobs/approvals rows are touched.
      await client.query('update public.director_intake_gate set paused=$1 where id=1', [paused]);
      await client.query('insert into public.director_intake_gate_events(id,paused,actor) values($1,$2,$3)', [requestId, paused, actor]);

      // Normal path: return new state, outer wrapper will COMMIT
      return { paused, replayed: false, requestId };
    });
  }

  // Read-only database snapshot for drain observation: ONE SELECT in a single
  // statement, so statement_timestamp() and all reads share one consistent
  // statement snapshot (default read committed — no transaction is opened).
  // Pure read: no writes, no network calls, no external-state analysis, and no
  // ready/safeToStop verdict. A missing gate row yields null paused (never a
  // fabricated false); counts cover every existing state of public.jobs and
  // public.attempts independently — attempts are never filtered by job state;
  // coalesce(...,'{}'::jsonb) keeps empty tables as {} instead of null. Runs
  // through the dedicated operator pool — never the runtime pool; without it
  // the method fails closed with GATE_OPERATOR_UNCONFIGURED before any query.
  async getDrainSnapshot(): Promise<{
    capturedAt: string;
    claimPaused: boolean | null;
    intakePaused: boolean | null;
    jobStates: Record<string, number>;
    attemptStates: Record<string, number>;
    unknownWithExternalId: number;
    unknownWithoutExternalId: number;
    scope: 'database_snapshot_only';
  }> {
    if (!this.operatorPool) throw new Error('GATE_OPERATOR_UNCONFIGURED');

    return withCheckedGate(this.pool, this.operatorPool, async (client) => {
      const result = await client.query(`
        select statement_timestamp() as captured_at,
          (select paused from public.director_claim_gate where id=1) as claim_paused,
          (select paused from public.director_intake_gate where id=1) as intake_paused,
          coalesce((select jsonb_object_agg(state::text, n)
            from (select state, count(*) as n from public.jobs group by state) g), '{}'::jsonb) as job_states,
          coalesce((select jsonb_object_agg(state::text, n)
            from (select state, count(*) as n from public.attempts group by state) g), '{}'::jsonb) as attempt_states,
          (select count(*) from public.attempts where state='unknown' and external_run_id is not null) as unknown_with_external_id,
          (select count(*) from public.attempts where state='unknown' and external_run_id is null) as unknown_without_external_id
      `);

      const row = result.rows[0];
      return {
        capturedAt: row.captured_at.toISOString(),
        claimPaused: row.claim_paused ?? null,
        intakePaused: row.intake_paused ?? null,
        jobStates: row.job_states,
        attemptStates: row.attempt_states,
        unknownWithExternalId: Number(row.unknown_with_external_id),
        unknownWithoutExternalId: Number(row.unknown_without_external_id),
        scope: 'database_snapshot_only',
      };
    });
  }

  // Read-only paging over attempts stuck in state='unknown' for manual
  // reconciliation. ONE SELECT, strictly ordered by the UUID primary key — no
  // timestamps, so page order is stable and deterministic under concurrent
  // changes. Each call reads its own statement snapshot: pages are separate
  // snapshots and this method makes no completeness claim when rows change
  // between calls. Pure read: no state changes, no backend calls, no writes.
  // Only attemptId/jobId/hasExternalRunId are returned — external_run_id,
  // error_detail and user data never leave the database through this method.
  // The API performs strict validation of limit/cursor; this method re-checks
  // fail-fast BEFORE any query: limit must be an integer in 1..100 and a
  // non-null cursor must be a canonical UUID. Invalid input throws without
  // touching the pool. nextCursor is the id of the last returned row, present
  // only when at least one further unknown row exists (limit+1 fetched).
  async listUnknownAttempts(limit: number, cursor: string | null): Promise<{
    attempts: Array<{ attemptId: string; jobId: string; hasExternalRunId: boolean }>;
    nextCursor: string | null;
    scope: 'database_pages_not_snapshot';
  }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_LIMIT');
    if (cursor !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) throw new Error('INVALID_CURSOR');
    const result = await this.pool.query(
      `select id, job_id, external_run_id is not null as has_external_run_id
       from public.attempts
       where state='unknown' and ($1::uuid is null or id > $1::uuid)
       order by id asc limit $2`,
      [cursor, limit + 1],
    );
    const rows = result.rows;
    const hasMore = rows.length > limit;
    const attempts = rows.slice(0, limit).map((row) => ({ attemptId: row.id as string, jobId: row.job_id as string, hasExternalRunId: Boolean(row.has_external_run_id) }));
    return { attempts, nextCursor: hasMore && attempts.length ? attempts[attempts.length - 1].attemptId : null, scope: 'database_pages_not_snapshot' };
  }
}
