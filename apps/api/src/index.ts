import Fastify from 'fastify';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { canonicalJson } from './pg-jobs.js';
import { readFileSync } from 'node:fs';
import { createAttemptRepository, createNodeRepository, createAssetStorage } from './storage-factory.js';
import { compileDirectorPrompt, compileH3Ref2VAPrompt } from '@qwendirector/contracts/prompt';
import { compileH3TimedEvents, normalizeH3EventPlan } from '@qwendirector/contracts/h3-event-plan';
import { InMemoryAttemptRepository } from './repository.js';
import { createH3WorkflowProfile, createH3RefModWorkflowProfile } from '@qwendirector/workflow-adapters/h3-profile';
import { preflightH3Runtime, preflightH3RefModRuntime, validateH3Workflow, validateH3RefModWorkflow } from '@qwendirector/workflow-adapters/h3-workflow';
import { buildPlannerContinuityContext, compileProjectDirectorTimeline, normalizeMontageShotMetadata, planBrief } from '@qwendirector/contracts/planner';
import { planBriefWithLocalModel } from './local-planner.js';
import { createWorkbenchPlan, type WorkbenchKind } from '@qwendirector/workflow-adapters/workbenches';
import { digestWorkflow, prepareWorkbenchGraph, validateWorkbenchGraph, validateWorkbenchRuntimeSchema, WORKBENCH_WORKFLOW_SPECS } from '@qwendirector/workflow-adapters/workbench-catalog';
import { WORKBENCH_CONTRACTS } from '@qwendirector/workflow-adapters/workbenches';
import { convertComfyUiWorkflowToApi } from '@qwendirector/workflow-adapters/workflow-import';
import { validateComfyApiWorkflowSchema } from '@qwendirector/workflow-adapters/comfy-schema';
import { registerAnimaticExportRoute } from './animatic-export.js';
import { registerStoryboardRoutes } from './storyboard-routes.js';
import { directorJobErrorStatus } from './director-job-errors.js';

type State = 'awaiting_approval' | 'queued' | 'leased' | 'running' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled';
type Job = { id: string; shotId: string; planHash: string; requestHash: string; state: State; createdAt: string; adapterId?: string; plan?: Record<string, unknown> };
const jobs = new Map<string, Job>();
const byKey = new Map<string, Job>();
type DirectorMemoryJob = { jobId: string; state: State; planHash: string; requestHash: string; projectId: string; sceneId: string; shotId: string };
const directorJobsByKey = new Map<string, DirectorMemoryJob>();
const attempts = createAttemptRepository();
const nodes = createNodeRepository();
const assetStorage = createAssetStorage();
const configuredImportLimit = Number(process.env.QWEN_MAX_IMPORT_BYTES ?? 104857600);
const configuredOutputLimit = Number(process.env.QWEN_MAX_OUTPUT_BYTES ?? 536870912);
const maxOutputBytes = Number.isSafeInteger(configuredOutputLimit) && configuredOutputLimit > 0 ? configuredOutputLimit : 536870912;
const apiBodyLimit = Number.isSafeInteger(configuredImportLimit) && configuredImportLimit > 0 ? Math.min(Math.max(configuredImportLimit, maxOutputBytes) * 2, 1073741824) : 2097152;
const tlsCertFile = process.env.QWEN_TLS_CERT_FILE;
const tlsKeyFile = process.env.QWEN_TLS_KEY_FILE;
if ((tlsCertFile && !tlsKeyFile) || (!tlsCertFile && tlsKeyFile)) throw new Error('QWEN_TLS_CERT_AND_KEY_REQUIRED');
const fastifyOptions: any = {
  logger: {
    level: process.env.QWEN_LOG_LEVEL ?? 'info',
    redact: ['req.headers.authorization', 'req.headers["x-qwen-gate-token"]'],
  },
  bodyLimit: apiBodyLimit,
};
if (tlsCertFile && tlsKeyFile) fastifyOptions.https = { cert: readFileSync(tlsCertFile), key: readFileSync(tlsKeyFile) };
export const app = Fastify(fastifyOptions);
const metrics = { requests: 0, errors: 0 };
app.addHook('onRequest', async () => { metrics.requests++; });
app.addHook('onResponse', async (_request, reply) => { if (reply.statusCode >= 500) metrics.errors++; });
app.addHook('onClose', async () => { if ('close' in attempts) await attempts.close(); });
app.addHook('preHandler', async (request, reply) => {
  const expected = process.env.QWEN_API_TOKEN;
  if (!expected || request.url === '/health' || request.url === '/ready' || request.url === '/metrics') return;
  const header = request.headers.authorization ?? '';
  const supplied = Buffer.from(header); const target = Buffer.from(`Bearer ${expected}`);
  if (supplied.length !== target.length || !timingSafeEqual(supplied, target)) return reply.code(401).send({ code:'UNAUTHORIZED' });
});
app.addHook('preHandler', async (request, reply) => {
  if (!('jobs' in attempts) || request.method !== 'POST') return;
  const path = request.url.split('?')[0];
  const match = path.match(/^\/v1\/jobs\/([^/]+)\/(approve|cancel)$/);
  const body = request.body as { shotId: string; planHash: string; idempotencyKey: string; requestHash: string; requiredCapabilities?: Record<string, unknown>; adapterId?: string; plan?: Record<string, unknown>; actor: string; retryBudget?: number } | undefined;
  try {
    if (path === '/v1/jobs') {
      if (!body || ![body.shotId,body.planHash,body.idempotencyKey,body.requestHash].every(v => typeof v === 'string' && v.length > 0)) return reply.code(400).send({code:'INVALID_INPUT'});
      const result = await attempts.jobs.create(body);
      return reply.code(result.replayed ? 200 : 201).send(result);
    }
    if (match?.[2] === 'approve') {
      if (!body) return reply.code(400).send({code:'INVALID_INPUT'});
      return reply.send(await attempts.jobs.approve(match[1],body.planHash,body.actor,body.retryBudget));
    }
    if (match?.[2] === 'cancel') return reply.send(await attempts.jobs.cancel(match[1]));
  } catch(e) {
    const error = e as Error & {code?:string};
    // Migration 029 intake-gate outcomes (jobs/approvals insert or transition to
    // 'queued'): QD003 = gate paused, QD004 = singleton gate row missing. Intercept
    // BEFORE the existing mapping so raw SQL messages never reach clients; other
    // routes keep their current handling.
    if (error.code === 'QD003') return reply.code(503).send({ code: 'INTAKE_GATE_PAUSED' });
    if (error.code === 'QD004') return reply.code(503).send({ code: 'INTAKE_GATE_MISSING' });
    const code = ['22P02','23503'].includes(error.code ?? '') ? 'INVALID_INPUT' : error.message;
    const known = ['INVALID_INPUT','INVALID_STATE','NOT_FOUND','APPROVAL_REQUIRED','IDEMPOTENCY_CONFLICT','COMFY_REQUIREMENTS_UNKNOWN'];
    return reply.code(code === 'INVALID_INPUT' ? 400 : code === 'NOT_FOUND' ? 404 : known.includes(code) ? 409 : 500).send({code:known.includes(code) ? code : 'STORAGE_ERROR'});
  }
});

app.get('/health', async () => ({ status: 'ok', service: 'qwendirector-api' }));
app.get('/metrics', async (_request, reply) => { reply.type('text/plain; version=0.0.4'); return `qwendirector_http_requests_total ${metrics.requests}\nqwendirector_http_errors_total ${metrics.errors}\n`; });
app.get('/ready', async (_request, reply) => {
  const llmHeaders = process.env.QWEN_LLAMA_API_KEY ? { authorization: `Bearer ${process.env.QWEN_LLAMA_API_KEY}` } : undefined;
  const checks: Array<[string, string, Record<string,string> | undefined]> = [
    ['comfyui', `${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}/system_stats`, undefined],
    ['llama.cpp', `${process.env.QWEN_LLAMA_URL ?? 'http://127.0.0.1:8081'}/health`, llmHeaders],
  ];
  const results: Array<{id:string;ok:boolean;status:number|null;required:boolean}> = await Promise.all(checks.map(async ([id, url, headers]) => { try { const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) }); return { id, ok: response.ok, status: response.status, required: id === 'comfyui' }; } catch { return { id, ok:false, status:null, required: id === 'comfyui' }; } }));
  try { await (attempts as any).ready(); results.push({ id:'storage', ok:true, status:200, required:true }); } catch { results.push({ id:'storage', ok:false, status:null, required:true }); }
  const ready = results.filter((item) => item.required).every((item) => item.ok);
  const degraded = results.some((item) => !item.required && !item.ok);
  return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', degraded, checkedAt: new Date().toISOString(), checks: results });
});
app.get('/v1/runtime', async () => {
  const llmHeaders = process.env.QWEN_LLAMA_API_KEY ? { authorization: `Bearer ${process.env.QWEN_LLAMA_API_KEY}` } : undefined;
  const checks = [
    { id:'comfyui', base: process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188', paths:['/system_stats','/object_info'] as string[], headers: undefined as Record<string,string> | undefined },
    { id:'llama.cpp', base: process.env.QWEN_LLAMA_URL ?? 'http://127.0.0.1:8081', paths:['/health','/v1/models'] as string[], headers: llmHeaders },
  ];
  const result = await Promise.all(checks.map(async (check) => {
    const started = Date.now();
    let capabilities: Record<string, unknown> | undefined;
    let resources: { vramDevices: Array<{ name: string; type?: string; totalBytes: number; freeBytes: number; torchTotalBytes?: number; torchFreeBytes?: number }> } | undefined;
    const statuses = await Promise.all(check.paths.map(async (path) => {
      try {
        const response = await fetch(`${check.base}${path}`, { headers: check.headers });
        if (check.id === 'comfyui' && response.ok && path === '/system_stats') {
          try {
            const stats = await response.json() as { devices?: Array<Record<string, unknown>> };
            const vramDevices = (Array.isArray(stats.devices) ? stats.devices : []).flatMap((device, index) => {
              const totalBytes = device.vram_total; const freeBytes = device.vram_free;
              if (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes <= 0 || typeof freeBytes !== 'number' || !Number.isFinite(freeBytes) || freeBytes < 0) return [];
              const torchTotalBytes = device.torch_vram_total; const torchFreeBytes = device.torch_vram_free;
              return [{
                name: typeof device.name === 'string' ? device.name.slice(0, 120) : `GPU ${index}`,
                ...(typeof device.type === 'string' ? { type: device.type.slice(0, 40) } : {}),
                totalBytes, freeBytes,
                ...(typeof torchTotalBytes === 'number' && Number.isFinite(torchTotalBytes) && torchTotalBytes >= 0 ? { torchTotalBytes } : {}),
                ...(typeof torchFreeBytes === 'number' && Number.isFinite(torchFreeBytes) && torchFreeBytes >= 0 ? { torchFreeBytes } : {}),
              }];
            });
            if (vramDevices.length) resources = { vramDevices };
          } catch { /* resource telemetry is optional; runtime health still stands */ }
        }
        if (check.id === 'comfyui' && path === '/object_info' && response.ok) {
          try {
            const info = await response.json() as Record<string, any>;
            const loraValues = info.LoraLoaderModelOnly?.input?.required?.lora_name?.[0];
            const h3Loras = Array.isArray(loraValues) ? loraValues.filter((name: unknown): name is string => typeof name === 'string' && /minimax.*h3|h3.*minimax/i.test(name)) : [];
            capabilities = {
              h3: ['MiniMaxH3ReferenceToVideo','RandomNoise','SaveVideo'].every((name) => name in info),
              h3Fl2va: ['MiniMaxH3ImageToVideo','RandomNoise','SaveVideo','LoadImage'].every((name) => name in info),
              classes: ['MiniMaxH3ReferenceToVideo','MiniMaxH3ImageToVideo','RandomNoise','SaveVideo','LoadImage'].filter((name) => name in info),
              optimizationNodes: ['MiniMaxH3MemoryEfficientSageAttentionPatch','ModelAttentionBackend','MiniMaxLowVRAMAttention','EasyCache','LazyCache','LatentUpscale','LatentUpscaleBy'].filter((name) => name in info),
              h3Loras,
            };
          } catch { /* health remains valid when capability payload is unavailable */ }
        }
        return { path, status: response.status, ok: response.ok };
      } catch { return { path, status: null, ok: false }; }
    }));
    return { id:check.id, ok:statuses.every((item) => item.ok), latencyMs:Date.now()-started, checks:statuses, ...(capabilities ? { capabilities } : {}), ...(resources ? { resources } : {}) };
  }));
  let nodeSnapshot: unknown[] | undefined;
  if (nodes && 'list' in nodes) {
    try { nodeSnapshot = await (nodes as any).list(); } catch { nodeSnapshot = undefined; }
  }
  return { checkedAt:new Date().toISOString(), runtimes:result, ...(nodeSnapshot ? { nodes: nodeSnapshot } : {}) };
});
app.get('/v1/runtime/comfy-schema', async (_request, reply) => { try { const response=await fetch(`${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}/object_info`); if (!response.ok) return reply.code(502).send({code:`COMFY_SCHEMA_${response.status}`}); const info=await response.json() as Record<string, unknown>; const names=['MiniMaxH3ReferenceToVideo','MiniMaxH3ImageToVideo','EmptyMiniMaxH3LatentAV','RandomNoise','SaveVideo','LoadImage','LoadAudio']; return { source:'comfyui/object_info', classes:Object.fromEntries(names.filter((name)=>name in info).map((name)=>[name,info[name]])) }; } catch { return reply.code(503).send({code:'COMFY_SCHEMA_UNAVAILABLE'}); } });
app.post<{ Body: { workflow: unknown } }>('/v1/workflows/convert', async (request, reply) => {
  try {
    if (!request.body?.workflow) return reply.code(400).send({ code: 'WORKFLOW_REQUIRED' });
    const response = await fetch(`${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}/object_info`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return reply.code(502).send({ code: `COMFY_SCHEMA_${response.status}` });
    const schema = await response.json() as Record<string, any>;
    const graph = convertComfyUiWorkflowToApi(request.body.workflow, schema);
    const validated = validateComfyApiWorkflowSchema(graph, schema);
    return { graph, classes: validated.classes, nodes: validated.nodes };
  } catch (error) { return reply.code(400).send({ code: (error as Error).message }); }
});
app.get('/v1/workflow-profiles', async (_request, reply) => { if (!('listWorkflowProfiles' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); return { profiles: await (attempts as any).listWorkflowProfiles() }; });
app.get('/v1/workflow-profiles/catalog', async (_request, reply) => { if (!('listWorkflowProfileCatalog' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); return { profiles: await (attempts as any).listWorkflowProfileCatalog() }; });
app.get<{ Params:{id:string} }>('/v1/workflow-profiles/:id', async (request, reply) => { if (!('getWorkflowProfile' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); const profile=await (attempts as any).getWorkflowProfile(request.params.id); return profile ?? reply.code(404).send({code:'NOT_FOUND'}); });
app.post<{ Body: { id:string; name:string; graph:Record<string, any>; referenceBindings?: {mode?:'refmod-i2v'|'i2va-i2v'|'fl2va-i2v';imageNodeIds?:string[];audioNodeIds?:string[];videoNodeIds?:string[]} } }>('/v1/workflow-profiles', async (request, reply) => { if (!('saveWorkflowProfile' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); try { const body=request.body; const profile=body.referenceBindings?.mode === 'refmod-i2v' ? createH3RefModWorkflowProfile(body.id,body.name,body.graph,body.referenceBindings) : createH3WorkflowProfile(body.id,body.name,body.graph,body.referenceBindings); return reply.code(201).send(await (attempts as any).saveWorkflowProfile(profile)); } catch (e) { return reply.code(400).send({code:(e as Error).message}); } });
app.post<{ Params:{id:string} }>('/v1/workflow-profiles/:id/preflight', async (request, reply) => { if (!('getWorkflowProfile' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); const profile=await (attempts as any).getWorkflowProfile(request.params.id); if (!profile) return reply.code(404).send({code:'NOT_FOUND'}); try { const refmod=profile.reference_bindings?.mode === 'refmod-i2v'; const boundary=refmod ? validateH3RefModWorkflow(profile.graph,profile.reference_bindings) : validateH3Workflow(profile.graph); const runtime=refmod ? await preflightH3RefModRuntime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188',profile.graph,boundary as ReturnType<typeof validateH3RefModWorkflow>) : await preflightH3Runtime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188', profile.graph); return {profileId:profile.id,graphHash:profile.graph_hash,boundary,runtime,revision:profile.revision,active:profile.active === true,tested:true}; } catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
app.post<{ Params:{id:string} }>('/v1/workflow-profiles/:id/test', async (request, reply) => { if (!('getWorkflowProfile' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); const profile=await (attempts as any).getWorkflowProfile(request.params.id); if (!profile) return reply.code(404).send({code:'NOT_FOUND'}); try { const refmod=profile.reference_bindings?.mode === 'refmod-i2v'; const boundary=refmod ? validateH3RefModWorkflow(profile.graph,profile.reference_bindings) : validateH3Workflow(profile.graph); const runtime=refmod ? await preflightH3RefModRuntime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188',profile.graph,boundary as ReturnType<typeof validateH3RefModWorkflow>) : await preflightH3Runtime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188', profile.graph); return {profileId:profile.id,graphHash:profile.graph_hash,boundary,runtime,revision:profile.revision,active:profile.active === true,tested:true}; } catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
app.get<{ Params:{id:string} }>('/v1/workflow-profiles/:id/revisions', async (request, reply) => { if (!('listWorkflowProfileRevisions' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'}); return { profileId:request.params.id, revisions:await (attempts as any).listWorkflowProfileRevisions(request.params.id) }; });
app.post<{ Params:{id:string;revision:string} }>('/v1/workflow-profiles/:id/revisions/:revision/activate', async (request, reply) => {
  if (!('activateWorkflowProfileRevision' in attempts)) return reply.code(501).send({code:'WORKFLOW_PROFILE_STORAGE_UNAVAILABLE'});
  const revision=Number(request.params.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) return reply.code(400).send({code:'INVALID_REVISION'});
  const profile=await (attempts as any).getWorkflowProfile(request.params.id);
  if (!profile) return reply.code(404).send({code:'NOT_FOUND'});
  try {
    const revisionRow=(await (attempts as any).listWorkflowProfileRevisions(request.params.id)).find((item:any)=>Number(item.revision)===revision);
    if (!revisionRow) return reply.code(404).send({code:'REVISION_NOT_FOUND'});
    const graph=revisionRow.graph;
    const bindings=revisionRow.reference_bindings ?? profile.reference_bindings ?? {};
    const refmod=bindings.mode==='refmod-i2v';
    const boundary=refmod ? validateH3RefModWorkflow(graph,bindings) : validateH3Workflow(graph);
    const runtime=refmod
      ? await preflightH3RefModRuntime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188',graph,boundary as ReturnType<typeof validateH3RefModWorkflow>)
      : await preflightH3Runtime(process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188',graph);
    const activated=await (attempts as any).activateWorkflowProfileRevision(request.params.id,revision);
    if (!activated) return reply.code(404).send({code:'REVISION_NOT_FOUND'});
    const derived=refmod ? createH3RefModWorkflowProfile(request.params.id,profile.name,graph,bindings) : createH3WorkflowProfile(request.params.id,profile.name,graph,bindings);
    return {profileId:request.params.id,revision,active:true,graphHash:activated.graph_hash,boundary,runtime,qualityHint:derived.qualityHint,samplingSteps:derived.samplingSteps,loras:derived.loras};
  } catch (e) { return reply.code(409).send({code:(e as Error).message}); }
});
app.get('/v1/projects', async (_request, reply) => { if (!('listProjects' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); return { projects: await (attempts as any).listProjects() }; });
app.post<{ Body:{name:string} }>('/v1/projects', async (request, reply) => { if (!('createProject' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return reply.code(201).send(await (attempts as any).createProject(request.body?.name)); } catch (e) { return reply.code(400).send({code:(e as Error).message}); } });
app.post<{ Params:{projectId:string}; Body:{title:string} }>('/v1/projects/:projectId/scenes', async (request, reply) => { if (!('createScene' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return reply.code(201).send(await (attempts as any).createScene(request.params.projectId,request.body?.title)); } catch (e) { const code=(e as Error).message; return reply.code(code==='PROJECT_NOT_FOUND'?404:400).send({code}); } });
app.post<{ Params:{sceneId:string}; Body:{timeline:unknown;assetVersionByMediaKey:Record<string,string>} }>('/v1/scenes/:sceneId/aimixer/import', async (request, reply) => {
  if (!('importMiniMaxDirectorTimeline' in attempts)) return reply.code(501).send({code:'AIMIXER_IMPORT_STORAGE_UNAVAILABLE'});
  try {
    const result = await (attempts as any).importMiniMaxDirectorTimeline(request.params.sceneId, request.body?.timeline, request.body?.assetVersionByMediaKey);
    return reply.code(result.replayed ? 200 : 201).send({ ...result, status:'draft', requiresManualJobReview:true });
  } catch (error) {
    const code = (error as Error).message;
    const status = code === 'SCENE_NOT_FOUND' ? 404 : code === 'AIMIXER_IMPORT_MAPPING_CONFLICT' ? 409 : 400;
    return reply.code(status).send({code});
  }
});
app.patch<{ Params:{projectId:string}; Body:{sceneIds:string[]} }>('/v1/projects/:projectId/scenes/order', async (request, reply) => { if (!('reorderScenes' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return { projectId:request.params.projectId, scenes:await (attempts as any).reorderScenes(request.params.projectId,request.body?.sceneIds) }; } catch (e) { const code=(e as Error).message; return reply.code(code==='PROJECT_NOT_FOUND'?404:400).send({code}); } });
app.post<{ Params:{sceneId:string}; Body:{title:string;durationSeconds?:number} }>('/v1/scenes/:sceneId/shots', async (request, reply) => { if (!('createShot' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return reply.code(201).send(await (attempts as any).createShot(request.params.sceneId,request.body?.title,request.body?.durationSeconds)); } catch (e) { const code=(e as Error).message; return reply.code(code==='SCENE_NOT_FOUND'?404:400).send({code}); } });
app.patch<{ Params:{sceneId:string}; Body:{shotIds:string[]} }>('/v1/scenes/:sceneId/shots/order', async (request, reply) => { if (!('reorderShots' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return { sceneId:request.params.sceneId, shots:await (attempts as any).reorderShots(request.params.sceneId,request.body?.shotIds) }; } catch (e) { const code=(e as Error).message; return reply.code(code==='SCENE_NOT_FOUND'?404:400).send({code}); } });
app.patch<{ Params:{projectId:string}; Body:{name:string} }>('/v1/projects/:projectId', async (request, reply) => { if (!('renameProject' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).renameProject(request.params.projectId,request.body?.name); } catch (e) { const code=(e as Error).message; return reply.code(code==='PROJECT_NOT_FOUND'?404:400).send({code}); } });
app.patch<{ Params:{sceneId:string}; Body:{title:string} }>('/v1/scenes/:sceneId', async (request, reply) => { if (!('renameScene' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).renameScene(request.params.sceneId,request.body?.title); } catch (e) { const code=(e as Error).message; return reply.code(code==='SCENE_NOT_FOUND'?404:400).send({code}); } });
app.patch<{ Params:{shotId:string}; Body:{title:string;durationSeconds?:number} }>('/v1/shots/:shotId', async (request, reply) => { if (!('renameShot' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).renameShot(request.params.shotId,request.body?.title,request.body?.durationSeconds); } catch (e) { const code=(e as Error).message; return reply.code(code==='SHOT_NOT_FOUND'?404:400).send({code}); } });
app.get<{ Querystring:{state?:string} }>('/v1/jobs', async (request, reply) => { if (!('listJobs' in attempts)) return reply.code(501).send({code:'JOB_STORAGE_UNAVAILABLE'}); return { jobs:await (attempts as any).listJobs(request.query.state) }; });
app.get<{ Params: { projectId: string } }>('/v1/projects/:projectId', async (request, reply) => { if (!('getProject' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); const project = await (attempts as any).getProject(request.params.projectId); return project ?? reply.code(404).send({code:'NOT_FOUND'}); });
app.post<{ Params:{projectId:string}; Body:{assetVersionId:string;role:'master_audio'|'reference'|'source_video'|'deliverable';logicalName:string;actor:string} }>('/v1/projects/:projectId/assets', async (request, reply) => {
  if (!('attachProjectAsset' in attempts)) return reply.code(501).send({code:'ASSET_STORAGE_UNAVAILABLE'});
  try { return await (attempts as any).attachProjectAsset(request.params.projectId,request.body?.assetVersionId,request.body?.role,request.body?.logicalName,request.body?.actor); }
  catch (e) { const code=(e as Error).message; const status=code==='PROJECT_NOT_FOUND'||code==='ASSET_NOT_FOUND'?404:400; return reply.code(status).send({code}); }
});
app.get<{ Params: { projectId: string } }>('/v1/projects/:projectId/export', async (request, reply) => { if (!('getProject' in attempts)) return reply.code(501).send({code:'PROJECT_STORAGE_UNAVAILABLE'}); const project = await (attempts as any).getProject(request.params.projectId); if (!project) return reply.code(404).send({code:'NOT_FOUND'}); const manifest={schema_version:'1.0',project_id:project.id,project_name:project.name,created_at:project.created_at,scenes:project.scenes,jobs:project.jobs ?? [],assets:project.assets ?? []}; reply.header('content-type','application/json; charset=utf-8').header('content-disposition',`attachment; filename="qwendirector-project-${project.id}.manifest.json"`).header('cache-control','no-store'); return manifest; });
app.get<{ Querystring: { projectId?: string } }>('/v1/assets', async (request, reply) => { if (!('listAssets' in attempts)) return reply.code(501).send({code:'ASSET_STORAGE_UNAVAILABLE'}); return { assets: await (attempts as any).listAssets(request.query.projectId) }; });
app.get<{ Params: { id: string } }>('/v1/jobs/:id', async (request, reply) => {
  if ('jobs' in attempts) { const job = await (attempts as any).jobs.get(request.params.id); return job ? job : reply.code(404).send({ code: 'NOT_FOUND' }); }
  const job = jobs.get(request.params.id); return job ? job : reply.code(404).send({ code: 'NOT_FOUND' });
});
app.get<{ Params: { id: string } }>('/v1/jobs/:id/attempts', async (request, reply) => {
  if (!('listAttempts' in attempts)) return reply.code(501).send({ code: 'ATTEMPT_STORAGE_UNAVAILABLE' });
  const detail = 'jobs' in attempts ? await (attempts as any).jobs.get(request.params.id) : jobs.get(request.params.id);
  if (!detail) return reply.code(404).send({ code: 'NOT_FOUND' });
  return { jobId: request.params.id, attempts: await (attempts as any).listAttempts(request.params.id) };
});
app.get<{ Params: { id: string } }>('/v1/jobs/:id/routing', async (request, reply) => {
  if (!('routing' in attempts) || typeof (attempts as any).routing !== 'function') return reply.code(501).send({ code: 'ROUTING_STORAGE_UNAVAILABLE' });
  try { return await (attempts as any).routing(request.params.id); }
  catch (e) { const code = (e as Error).message; return reply.code(code === 'NOT_FOUND' ? 404 : 500).send({ code }); }
});
app.get<{ Params: { id: string } }>('/v1/jobs/:id/result', async (request, reply) => { if (!('getJobResult' in attempts)) return reply.code(501).send({code:'RESULT_STORAGE_UNAVAILABLE'}); const result=await (attempts as any).getJobResult(request.params.id); return result ?? reply.code(404).send({code:'NOT_FOUND'}); });
app.get<{ Params: { id: string } }>('/v1/jobs/:id/export', async (request, reply) => { if (!('getJobResult' in attempts)) return reply.code(501).send({code:'RESULT_STORAGE_UNAVAILABLE'}); const result=await (attempts as any).getJobResult(request.params.id); if (!result) return reply.code(404).send({code:'NOT_FOUND'}); reply.header('content-type','application/json; charset=utf-8').header('content-disposition',`attachment; filename="qwendirector-${request.params.id}.manifest.json"`).header('cache-control','no-store'); return result; });
app.post<{ Params:{id:string}; Body:{assetVersionId:string;actor:string} }>('/v1/jobs/:id/select-output', async (request, reply) => { if (!('selectJobOutput' in attempts)) return reply.code(501).send({code:'RESULT_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).selectJobOutput(request.params.id,request.body.assetVersionId,request.body.actor); } catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
app.get<{ Params: { projectId: string } }>('/v1/projects/:projectId/timeline', async (request, reply) => {
  if (!('getTimeline' in attempts)) return reply.code(501).send({ code: 'TIMELINE_STORAGE_UNAVAILABLE' });
  const scenes = await (attempts as any).getTimeline(request.params.projectId);
  return { projectId: request.params.projectId, scenes, directorTimeline:compileProjectDirectorTimeline(request.params.projectId, scenes) };
});
app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/shots/:id/prompt', async (request, reply) => { if (!('saveShotPrompt' in attempts)) return reply.code(501).send({ code:'SHOT_PROMPT_STORAGE_UNAVAILABLE' }); try { return await (attempts as any).saveShotPrompt(request.params.id, request.body ?? {}); } catch (e) { const code=(e as Error).message; return reply.code(code==='SHOT_NOT_FOUND'?404:400).send({code}); } });
app.patch<{ Params: { id: string }; Body: unknown }>('/v1/shots/:id/montage', async (request, reply) => {
  if (!('saveShotMontageMetadata' in attempts)) return reply.code(501).send({ code:'SHOT_MONTAGE_STORAGE_UNAVAILABLE' });
  try {
    const metadata = normalizeMontageShotMetadata(request.body) ?? {};
    return await (attempts as any).saveShotMontageMetadata(request.params.id, metadata);
  } catch (e) { const code=(e as Error).message; return reply.code(code==='SHOT_NOT_FOUND'?404:400).send({code}); }
});
app.get<{ Params: { assetVersionId: string } }>('/v1/assets/:assetVersionId', async (request, reply) => {
  if (attempts instanceof InMemoryAttemptRepository) {
    const asset = attempts.readAsset(request.params.assetVersionId);
    if (!asset) return reply.code(404).send({ code:'NOT_FOUND' });
    return reply.header('content-type', asset.mimeType).header('content-length', String(asset.bytes.byteLength))
      .header('x-content-sha256', asset.sha256).header('cache-control', 'no-store').send(asset.bytes);
  }
  if (!('getAsset' in attempts)) return reply.code(501).send({ code:'ASSET_STORAGE_UNAVAILABLE' });
  const asset = await (attempts as any).getAsset(request.params.assetVersionId); if (!asset) return reply.code(404).send({ code:'NOT_FOUND' });
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await assetStorage.openRead(asset.storage_key);
  } catch (err) {
    reply.header('cache-control', 'no-store');
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return reply.code(410).send({ code:'ASSET_BLOB_MISSING' });
    request.log.error({ err }, 'asset blob read failed');
    return reply.code(500).send({ code:'ASSET_BLOB_READ_FAILED' });
  }
  const filename = asset.storage_key.split('/').pop() || asset.id;
  reply.header('content-type', asset.mime_type).header('content-length', String(asset.byte_size)).header('x-content-sha256', asset.sha256).header('cache-control', 'private, max-age=31536000, immutable').header('content-disposition', `inline; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
  return reply.send(stream);
});
app.get<{ Params: { assetVersionId: string } }>('/v1/assets/:assetVersionId/lineage', async (request, reply) => { if (!('getAssetLineage' in attempts)) return reply.code(501).send({code:'ASSET_STORAGE_UNAVAILABLE'}); const lineage = await (attempts as any).getAssetLineage(request.params.assetVersionId); if (!lineage) return reply.code(404).send({code:'NOT_FOUND'}); return lineage; });
app.post<{ Body: { logicalName: string; sha256: string; mimeType: string; actor: string } }>('/v1/assets/recover-cas', async (request, reply) => {
  if (!('recoverCasAsset' in attempts)) return reply.code(501).send({ code:'ASSET_STORAGE_UNAVAILABLE' });
  try {
    const body = request.body ?? {};
    const asset = await (attempts as any).recoverCasAsset(body.logicalName, body.sha256, body.mimeType, body.actor, assetStorage, maxOutputBytes);
    return reply.code(201).send(asset);
  } catch (error) {
    const code = (error as Error).message;
    const status = code === 'INVALID_INPUT' || code === 'ASSET_OUTPUT_TOO_LARGE' ? 400 :
      code === 'ASSET_BLOB_MISSING' ? 404 : code === 'ASSET_BLOB_HASH_MISMATCH' ? 409 : 500;
    if (status === 500) {
      request.log.error({ err: error }, 'CAS recovery failed');
      return reply.code(500).send({ code:'ASSET_RECOVERY_FAILED' });
    }
    return reply.code(status).send({ code });
  }
});
app.post<{ Body: { logicalName:string; sha256:string; mimeType:string; contentBase64:string; actor:string; assetKind?:string; tags?:string[]; derivedFromAssetVersionIds?:string[] } }>('/v1/assets/import', async (request, reply) => { if (!('importAsset' in attempts)) return reply.code(501).send({code:'ASSET_STORAGE_UNAVAILABLE'}); try { const b=request.body; const bytes=Buffer.from(b.contentBase64 ?? '', 'base64'); const maxBytes=Number(process.env.QWEN_MAX_IMPORT_BYTES ?? 104857600); if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || bytes.length > maxBytes) throw new Error('ASSET_IMPORT_TOO_LARGE'); if (!b.logicalName || !b.sha256 || !b.mimeType || !b.actor || !bytes.length) throw new Error('INVALID_ASSET_IMPORT'); return reply.code(201).send(await (attempts as any).importAsset(b.logicalName,bytes,b.sha256,b.mimeType,b.actor,assetStorage,b.assetKind,b.tags,b.derivedFromAssetVersionIds)); } catch(e) { const code=(e as Error).message; return reply.code(code==='INVALID_ASSET_IMPORT'||code==='INVALID_ASSET_METADATA'||code==='LINEAGE_PARENT_NOT_FOUND'||code==='ASSET_IMPORT_TOO_LARGE'||code==='SHA256_MISMATCH'?400:500).send({code}); } });
app.post<{ Body: { project: string; scene: string; shot: string; projectId?:string; sceneId?:string; shotId?:string; idempotencyKey?:string; prompt?: string; camera?: string; action?: string; composition?: string; lighting?: string; sound?: string; music?: string; transition?: string; eventPlan?:import('@qwendirector/contracts/h3-event-plan').H3EventPlan|null; plannerDecision?: { decisionHash:string; sessionId:string; continuityAudit:import('@qwendirector/contracts/planner').PlannerContinuityAudit; continuityContext?:import('@qwendirector/contracts/planner').PlannerContinuityContext; continuityContextHash?:string; provenance:{ source:'local-planner'|'llama.cpp'; model?:string; toolsUsed?:string[]; createdAt:string } }; adapterId?: string; workflow?: Record<string, any>; workflowProfileId?: string; workflowProfileName?: string; workflowReferenceBindings?: { mode?: 'fl2va-i2v'|'refmod-i2v'; imageNodeIds?: string[]; audioNodeIds?: string[]; videoNodeIds?: string[]; workbenchKind?: WorkbenchKind; outputBindings?: Record<string,string> }; references?: Array<{ assetVersionId:string; filename:string; type?:'image'|'audio'|'video'; role?:'picture'|'actor'|'set'|'prop'|'layout'|'first-frame'|'last-frame'|'audio'|'video' }>; width?: number; height?: number; length?: number; seed?: number; storyboard?: { boardId: string; shotKey: string; basis: string; revision: number | null; sections: Record<string, string> } } }>('/v1/director/jobs', async (request, reply) => {
  const body = request.body;
  if (!body?.project?.trim() || !body.scene?.trim() || !body.shot?.trim() || (!body.storyboard && ![body.prompt,body.camera,body.action,body.composition,body.lighting,body.sound,body.transition].some((value) => value?.trim()))) return reply.code(400).send({ code: 'INVALID_INPUT' });
  // In-memory storage cannot verify ComfyUI inventory proof: refuse comfy jobs
  // on the Director path to avoid unsafe claims without PostgreSQL.
  if (!('jobs' in attempts) && (body.adapterId ?? 'llama.cpp') === 'comfyui') return reply.code(501).send({ code: 'COMFY_STORAGE_REQUIRED' });
  if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') return reply.code(400).send({ code: 'INVALID_INPUT' });
  const explicitKey = body.idempotencyKey?.trim();
  if ((body.projectId || body.sceneId || body.shotId) && !(body.projectId && body.sceneId && body.shotId)) return reply.code(400).send({ code: 'INCOMPLETE_CATALOG_REFERENCE' });
  const optInHeader = request.headers['x-director-idempotency'] === 'content';
  let normalizedBody = body;
  if (optInHeader && !explicitKey) {
    const derivedKey = `ui:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;
    normalizedBody = { ...body, idempotencyKey: derivedKey };
  }
  if ('jobs' in attempts) { try { const result = await (attempts as any).jobs.createDirector(normalizedBody); return reply.code(201).send({ ...result, project: body.project, scene: body.scene, shot: body.shot }); } catch (error) { const err = error as Error & {code?:string}; if (err.code === 'QD003') return reply.code(503).send({ code: 'INTAKE_GATE_PAUSED' }); if (err.code === 'QD004') return reply.code(503).send({ code: 'INTAKE_GATE_MISSING' }); const code = err.message; return reply.code(directorJobErrorStatus(code)).send({ code }); } }
  const trimmedKey = normalizedBody.idempotencyKey?.trim() || (body.shotId ? `director:${body.shotId}` : undefined);
  const inputShotId = body.shotId ?? null;
  const resolvedProjectId = body.projectId || randomUUID();
  const resolvedSceneId = body.sceneId || randomUUID();
  const resolvedShotId = body.shotId || randomUUID();
  const requestHash = createHash('sha256').update(canonicalJson(normalizedBody)).digest('hex');
  const key = trimmedKey ? JSON.stringify([inputShotId, trimmedKey]) : undefined;
  if (key) {
    const prior = directorJobsByKey.get(key);
    if (prior) {
      if (prior.requestHash !== requestHash) return reply.code(409).send({ code: 'IDEMPOTENCY_CONFLICT' });
      const currentJob = jobs.get(prior.jobId);
      return reply.code(201).send({ jobId: prior.jobId, projectId: prior.projectId, sceneId: prior.sceneId, shotId: prior.shotId, state: currentJob?.state ?? prior.state, planHash: prior.planHash, replayed: true, project: body.project, scene: body.scene, shot: body.shot });
    }
  }
  const jobId = randomUUID();
  if (normalizedBody.references !== undefined &&
      (!Array.isArray(normalizedBody.references) || normalizedBody.references.some((reference) =>
        !reference || typeof reference !== 'object' ||
        (reference.type !== undefined && !['image','audio','video'].includes(reference.type))))) {
    return reply.code(400).send({ code:'INVALID_REFERENCE_PLAN' });
  }
  const references = (normalizedBody.references ?? []).map((reference) => ({
    type: reference.type ?? 'image', role: reference.role,
  }));
  const adapterId = normalizedBody.adapterId ?? 'llama.cpp';
  let prompt: string;
  try {
    const frameCount = Number(normalizedBody.length ?? 124);
    const eventPlan = normalizedBody.eventPlan ? normalizeH3EventPlan(normalizedBody.eventPlan, frameCount) : undefined;
    try {
      prompt = compileH3Ref2VAPrompt({ ...normalizedBody, eventPlan }, references, frameCount);
    } catch (error) {
      if ((error as Error).message !== 'EMPTY_DIRECTOR_PROMPT') throw error;
      prompt = [compileDirectorPrompt(normalizedBody), eventPlan ? compileH3TimedEvents(eventPlan, frameCount) : ''].filter(Boolean).join('\n');
    }
  } catch (error) {
    const code = (error as Error).message;
    if (code === 'EMPTY_DIRECTOR_PROMPT' || code.startsWith('H3_EVENT_') || code.startsWith('H3_PROMPT_CONTRACT_')) return reply.code(400).send({ code });
    throw error;
  }
  const plan = { adapterId, prompt };
  const planHash = createHash('sha256').update(canonicalJson(plan)).digest('hex');
  const job: Job = { id: jobId, shotId: resolvedShotId, planHash, requestHash, state: 'awaiting_approval',
    createdAt: new Date().toISOString(), adapterId, plan };
  jobs.set(job.id, job);
  if (key) directorJobsByKey.set(key, { jobId: job.id, state: job.state, planHash: job.planHash, requestHash, projectId: resolvedProjectId, sceneId: resolvedSceneId, shotId: resolvedShotId });
  return reply.code(201).send({ jobId: job.id, projectId: resolvedProjectId, sceneId: resolvedSceneId, shotId: resolvedShotId, state: job.state, planHash: job.planHash, replayed: false, project: body.project, scene: body.scene, shot: body.shot });
});
app.post<{ Body: { nodeId?: string; resumeOnly?: boolean; instanceId: string; capabilities: Record<string, unknown> } }>('/v1/nodes/register', async (request, reply) => { if (!nodes) return reply.code(501).send({ code:'NODE_STORAGE_UNAVAILABLE' }); try { return await nodes.register(request.body); } catch (e) { return reply.code(409).send({ code:(e as Error).message }); } });
app.get('/v1/nodes', async (_request, reply) => { if (!nodes || !('list' in nodes)) return reply.code(501).send({ code:'NODE_STORAGE_UNAVAILABLE' }); return { nodes: await (nodes as any).list() }; });
app.post<{ Body: { prompt:string; camera?:string; action?:string; composition?:string; lighting?:string; sound?:string; music?:string; transition?:string; model?:string } }>('/v1/planner/plan', async (request, reply) => { if (typeof request.body?.prompt !== 'string' || !request.body.prompt.trim()) return reply.code(400).send({ code:'PLANNER_PROMPT_REQUIRED' }); return planBrief(request.body, request.body.model ?? 'local-planner'); });
app.post<{ Body: { projectId?:string } }>('/v1/planner/sessions', async (request, reply) => {
  if (!('createDirectorSession' in attempts)) return reply.code(501).send({ code:'DIRECTOR_SESSION_STORAGE_REQUIRED' });
  try {
    if (request.body?.projectId && 'getProject' in attempts && !(await (attempts as any).getProject(request.body.projectId))) return reply.code(404).send({ code:'PROJECT_NOT_FOUND' });
    return reply.code(201).send(await (attempts as any).createDirectorSession(request.body?.projectId));
  } catch { return reply.code(500).send({ code:'DIRECTOR_SESSION_STORAGE_FAILED' }); }
});
app.get<{ Params:{id:string} }>('/v1/planner/sessions/:id', async (request, reply) => {
  if (!('getDirectorSession' in attempts)) return reply.code(501).send({ code:'DIRECTOR_SESSION_STORAGE_REQUIRED' });
  const session = await (attempts as any).getDirectorSession(request.params.id);
  return session ? session : reply.code(404).send({ code:'DIRECTOR_SESSION_NOT_FOUND' });
});
app.post<{ Body: { prompt:string; camera?:string; action?:string; composition?:string; lighting?:string; sound?:string; music?:string; transition?:string; model?:string; sessionId?:string; shotId?:string; message?:string } }>('/v1/planner/assist', async (request, reply) => {
  if (typeof request.body?.prompt !== 'string' || !request.body.prompt.trim()) return reply.code(400).send({ code:'PLANNER_PROMPT_REQUIRED' });
  try {
    const body = request.body;
    if (body.message !== undefined && (typeof body.message !== 'string' || body.message.length > 3000)) return reply.code(400).send({code:'PLANNER_MESSAGE_INVALID'});
    let session: any = null;
    if (body.sessionId) {
      if (!('getDirectorSession' in attempts) || !('appendDirectorSessionExchange' in attempts)) return reply.code(501).send({ code:'DIRECTOR_SESSION_STORAGE_REQUIRED' });
      session = await (attempts as any).getDirectorSession(body.sessionId);
      if (!session) return reply.code(404).send({ code:'DIRECTOR_SESSION_NOT_FOUND' });
    }
    let project: unknown; let workflows: unknown;
    if (body.shotId && !session?.project_id) return reply.code(400).send({ code:'PLANNER_SHOT_CONTEXT_REQUIRES_PROJECT_SESSION' });
    if (session?.project_id && 'getProject' in attempts) {
      const catalog = await (attempts as any).getProject(session.project_id);
      const scenes = catalog?.scenes ?? [];
      const orderedShots = scenes.flatMap((scene:any) => (scene.shots ?? []).map((shot:any) => ({ ...shot, sceneTitle:scene.title })));
      const focusedIndex = body.shotId ? orderedShots.findIndex((shot:any) => shot.shotId === body.shotId) : -1;
      if (body.shotId && focusedIndex < 0) return reply.code(404).send({ code:'PLANNER_SHOT_NOT_IN_PROJECT' });
      const compactShot = (shot:any) => shot ? ({
        shotId:shot.shotId,
        sceneTitle:String(shot.sceneTitle ?? '').slice(0,160),
        title:String(shot.title ?? '').slice(0,160),
        durationSeconds:shot.durationSeconds,
        prompt:Object.fromEntries(Object.entries(shot.prompt ?? {}).filter(([key]) => ['prompt','camera','action','composition','lighting','sound','music','transition'].includes(key)).map(([key,value]) => [key,String(value ?? '').slice(0,500)])),
        continuityFromPrevious:String(shot.sourceMetadata?.continuityFromPrevious ?? '').slice(0,500),
        montageMetadata:(() => { try { return normalizeMontageShotMetadata(shot.sourceMetadata?.directing?.montage); } catch { return undefined; } })(),
        montageMetadataStatus:(() => { const raw=shot.sourceMetadata?.directing?.montage; if (raw === undefined || raw === null) return 'absent'; try { return normalizeMontageShotMetadata(raw) ? 'available' : 'absent'; } catch { return 'invalid'; } })(),
        references:(shot.references ?? []).slice(0,12).map((reference:any) => ({ assetVersionId:reference.id, logicalName:String(reference.logicalName ?? '').slice(0,180), mediaType:reference.mediaType, role:reference.role, assetKind:reference.asset_kind })),
      }) : undefined;
      const focusedShot = focusedIndex >= 0 ? {
        current:compactShot(orderedShots[focusedIndex]),
        previous:compactShot(orderedShots[focusedIndex - 1]),
        next:compactShot(orderedShots[focusedIndex + 1]),
        continuityContext:buildPlannerContinuityContext(orderedShots, body.shotId!),
      } : undefined;
      project = catalog ? {
        id:catalog.id,
        name:catalog.name,
        scenes:scenes.slice(0,5).map((scene:any)=>({title:scene.title,shots:(scene.shots ?? []).slice(0,8).map((shot:any)=>({title:shot.title,durationSeconds:shot.durationSeconds,prompt:JSON.stringify(shot.prompt ?? {}).slice(0,300)}))})),
        ...(focusedShot ? { focusedShot } : {}),
      } : undefined;
      if ('listWorkflowProfiles' in attempts) workflows = (await (attempts as any).listWorkflowProfiles()).slice(0,10).map((profile:any)=>({id:profile.id,name:profile.name,graphHash:profile.graph_hash,modelStack:profile.model_stack,qualityHint:profile.quality_hint,boundary:profile.boundary}));
    }
    const history = (session?.turns ?? []).filter((turn:any)=>turn.role === 'user' || turn.role === 'assistant').map((turn:any)=>({role:turn.role,content:String(turn.content).slice(0,12000)}));
    const requestText = body.message?.trim() || 'Составь shot plan по текущему брифу.';
    const toolsUsed = project ? ['list_active_workflows','read_selected_project', ...(body.shotId ? ['read_selected_shot','read_shot_references','read_adjacent_shots'] : [])] : [];
    const decision = await planBriefWithLocalModel(body, body.model, { history, project, workflows, request:requestText, toolNames:toolsUsed });
    const result = { ...decision, provenance:{ ...decision.provenance, toolsUsed } };
    if (session) {
      try { await (attempts as any).appendDirectorSessionExchange(session.id, Number(session.version), requestText, JSON.stringify({ sections:result.sections, continuityAudit:result.continuityAudit, ...(result.continuityContext ? { continuityContext:result.continuityContext, continuityContextHash:result.continuityContextHash } : {}) }), result.provenance); }
      catch (error) { if ((error as Error).message === 'DIRECTOR_SESSION_VERSION_CONFLICT') return reply.code(409).send({code:'DIRECTOR_SESSION_VERSION_CONFLICT'}); throw error; }
    }
    return result;
  }
  catch (error) { const message=(error as Error).message; const code=message.split(':')[0]; const detail=message.includes(':') ? message.slice(message.indexOf(':') + 1) : undefined; const unavailable=code==='PLANNER_LOCAL_MODEL_UNAVAILABLE'||code.startsWith('PLANNER_MODEL_LIST_'); const invalidConfig=code==='PLANNER_INPUT_INVALID'||message.endsWith('_CONFIG_INVALID'); return reply.code(invalidConfig ? 400 : unavailable ? 503 : 502).send({code: /^PLANNER_[A-Z0-9_]+$/.test(code) ? code : 'PLANNER_LOCAL_MODEL_FAILED', ...(detail ? { detail } : {})}); }
});
app.post<{ Body: { kind: WorkbenchKind; inputs: Record<string, unknown>; workflowDigest: string } }>('/v1/workbenches/plan', async (request, reply) => {
  try {
    const body = request.body;
    if (!body?.kind || !body.inputs || !body.workflowDigest) return reply.code(400).send({ code: 'WORKBENCH_PLAN_REQUIRED' });
    return createWorkbenchPlan(body.kind, body.inputs, body.workflowDigest);
  } catch (error) { return reply.code(400).send({ code: (error as Error).message }); }
});
app.get('/v1/workbenches/catalog', async () => ({ workbenches: WORKBENCH_CONTRACTS.map((contract) => ({ ...contract, workflow: WORKBENCH_WORKFLOW_SPECS[contract.kind] })) }));
app.post<{ Body: { kind: WorkbenchKind; graph: Record<string, any>; expectedDigest?: string; outputBindings?: Record<string,string>; imageNodeIds?: string[]; videoNodeIds?: string[] } }>('/v1/workbenches/validate', async (request, reply) => {
  try {
    const body = request.body;
    if (!body?.kind || !body.graph) return reply.code(400).send({ code: 'WORKBENCH_GRAPH_REQUIRED' });
    const graph = prepareWorkbenchGraph(body.kind, body.graph);
    const validation = validateWorkbenchGraph(body.kind, graph, body.expectedDigest, body.outputBindings, body.imageNodeIds, body.videoNodeIds);
    return { kind: body.kind, graph, ...validation, accepted: true };
  } catch (error) { return reply.code(400).send({ code: (error as Error).message }); }
});
app.post<{ Body: { id: string; name: string; kind: WorkbenchKind; graph: Record<string, any>; expectedDigest?: string; outputBindings?: Record<string,string>; imageNodeIds?: string[]; videoNodeIds?: string[] } }>('/v1/workbenches/profiles', async (request, reply) => {
  if (!('saveWorkbenchProfile' in attempts)) return reply.code(501).send({ code: 'WORKBENCH_PROFILE_STORAGE_UNAVAILABLE' });
  try {
    const body = request.body; if (!body?.id || !body.name || !body.kind || !body.graph) return reply.code(400).send({ code: 'WORKBENCH_PROFILE_REQUIRED' });
    const graph = prepareWorkbenchGraph(body.kind, body.graph);
    const validation = validateWorkbenchGraph(body.kind, graph, body.expectedDigest, body.outputBindings, body.imageNodeIds, body.videoNodeIds);
    const referenceBindings = { workbenchKind: body.kind, ...(validation.imageNodeIds.length ? { imageNodeIds: validation.imageNodeIds } : {}), ...(validation.videoNodeIds.length ? { videoNodeIds: validation.videoNodeIds } : {}) };
    return reply.code(201).send(await (attempts as any).saveWorkbenchProfile({ id: body.id, name: body.name, kind: body.kind, graph, graphHash: validation.digest, boundary: { classes: validation.classes, outputBindings: validation.outputBindings }, referenceBindings }));
  } catch (error) { return reply.code(400).send({ code: (error as Error).message }); }
});
app.post<{ Params: { id: string } }>('/v1/workbenches/profiles/:id/test', async (request, reply) => {
  if (!('getWorkflowProfile' in attempts)) return reply.code(501).send({ code: 'WORKBENCH_PROFILE_STORAGE_UNAVAILABLE' });
  const profile = await (attempts as any).getWorkflowProfile(request.params.id); if (!profile) return reply.code(404).send({ code: 'NOT_FOUND' });
  try {
    const kind = profile.reference_bindings?.workbenchKind as WorkbenchKind | undefined; if (!kind) throw new Error('WORKBENCH_KIND_MISSING');
    // Test the same normalized graph that job creation and the worker execute.
    // Legacy image-edit profiles may still store the empty-latent switch branch.
    const graph = prepareWorkbenchGraph(kind, profile.graph);
    const validation = validateWorkbenchGraph(kind, graph, undefined, profile.boundary?.outputBindings, profile.reference_bindings?.imageNodeIds, profile.reference_bindings?.videoNodeIds);
    const response = await fetch(`${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}/object_info`);
    if (!response.ok) throw new Error(`COMFY_SCHEMA_${response.status}`);
    const info = await response.json() as Record<string, unknown>;
    const runtime = validateWorkbenchRuntimeSchema(graph, info);
    return { profileId: profile.id, kind, storedGraphHash: profile.graph_hash, graphHash: validation.digest, runtime: { reachable: true, ...runtime }, tested: true, active: profile.active === true };
  } catch (error) { return reply.code(409).send({ code: (error as Error).message }); }
});
app.post<{ Params: { id: string } }>('/v1/workbenches/profiles/:id/activate', async (request, reply) => {
  if (!('getWorkflowProfile' in attempts) || !('activateWorkflowProfile' in attempts)) return reply.code(501).send({ code: 'WORKBENCH_PROFILE_STORAGE_UNAVAILABLE' });
  const profile = await (attempts as any).getWorkflowProfile(request.params.id); if (!profile) return reply.code(404).send({ code: 'NOT_FOUND' });
  try {
    const kind = profile.reference_bindings?.workbenchKind as WorkbenchKind | undefined; if (!kind) throw new Error('WORKBENCH_KIND_MISSING');
    const graph = prepareWorkbenchGraph(kind, profile.graph);
    validateWorkbenchGraph(kind, graph, undefined, profile.boundary?.outputBindings, profile.reference_bindings?.imageNodeIds, profile.reference_bindings?.videoNodeIds);
    const response = await fetch(`${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}/object_info`);
    if (!response.ok) throw new Error(`COMFY_SCHEMA_${response.status}`);
    validateWorkbenchRuntimeSchema(graph, await response.json() as Record<string, unknown>);
    const activated = await (attempts as any).activateWorkflowProfile(profile.id); return { profileId: profile.id, kind, active: activated?.active === true, graphHash: profile.graph_hash, executableGraphHash: digestWorkflow(graph) };
  } catch (error) { return reply.code(409).send({ code: (error as Error).message }); }
});
app.post<{ Querystring:{ staleSeconds?: string } }>('/v1/admin/nodes/reconcile', async (request, reply) => { if (!nodes || !('markStale' in nodes)) return reply.code(501).send({ code:'NODE_STORAGE_UNAVAILABLE' }); const seconds = request.query.staleSeconds ? Number(request.query.staleSeconds) : 30; if (!Number.isFinite(seconds) || seconds < 1) return reply.code(400).send({ code:'INVALID_STALE_WINDOW' }); const result = await (nodes as any).markStale(seconds); return { markedStale: result.rowCount ?? 0, staleSeconds: seconds }; });
app.post<{ Params: { id: string }; Body: { instanceId: string; capabilities?: Record<string, unknown> } }>('/v1/nodes/:id/heartbeat', async (request, reply) => { if (!nodes) return reply.code(501).send({ code:'NODE_STORAGE_UNAVAILABLE' }); try { return await nodes.heartbeat(request.params.id,request.body.instanceId,request.body.capabilities); } catch (e) { return reply.code(409).send({ code:(e as Error).message }); } });
app.post<{ Body: { nodeId?: string; comfyProbeId?: string } }>('/v1/worker/claim', async (request, reply) => {
  if ('claimNext' in attempts) {
    const nodeId = request.body?.nodeId ?? '00000000-0000-4000-8000-000000000001';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nodeId)) return reply.code(400).send({ code: 'INVALID_NODE_ID' });
    const comfyProbeId = typeof request.body?.comfyProbeId === 'string' && request.body.comfyProbeId.trim() ? request.body.comfyProbeId : undefined;
    let attempt: any;
    try {
      attempt = await (attempts as any).claimNext(nodeId, comfyProbeId);
    } catch (error) {
      // Claim-gate outcomes from migration 027's trigger: QD001 = gate paused
      // (worker treats 204-no-body exactly like an empty queue), QD002 = the
      // singleton gate row is missing (system fault -> 503). Any other storage
      // error is rethrown so Fastify's existing error handler surfaces it.
      const code = (error as Error & { code?: string }).code;
      if (code === 'QD001') return reply.code(204).send();
      if (code === 'QD002') return reply.code(503).send({ code: 'CLAIM_GATE_MISSING' });
      throw error;
    }
    if (!attempt) return reply.code(204).send();
    // receiptPersistenceVersion: 1 — capability marker for this response only.
    // Present when the storage backend genuinely supports recordExternalRunId;
    // absent otherwise (204 and in-memory paths never claim support).
    const receiptSupported = 'recordExternalRunId' in attempts;
    return { jobId: attempt.jobId, attemptId: attempt.id, fencingToken: Number(attempt.fencing_token), planHash: attempt.planHash, approvedPlanHash: attempt.approvedPlanHash, adapterId: attempt.adapterId, plan: attempt.plan, requiredCapabilities: attempt.requiredCapabilities, ...(receiptSupported ? { receiptPersistenceVersion: 1 } : {}) };
  }
  const job = [...jobs.values()].find((candidate) => candidate.state === 'queued');
  if (!job) return reply.code(204).send();
  try {
    const attempt = (attempts as InMemoryAttemptRepository).claim(job.id, request.body?.nodeId ?? 'local');
    job.state = 'leased';
    return { jobId: job.id, attemptId: attempt.id, fencingToken: attempt.fencingToken, planHash: job.planHash, ...(job.adapterId !== undefined ? { adapterId: job.adapterId } : {}), ...(job.plan !== undefined ? { plan: job.plan } : {}) };
  } catch (e) { return reply.code(409).send({ code: (e as Error).message }); }
});
app.post<{ Body: { shotId: string; planHash: string; idempotencyKey: string; requestHash: string; adapterId?: string; plan?: Record<string, unknown> } }>('/v1/jobs', async (request, reply) => {
  const body = request.body;
  if (!body?.shotId || !body.planHash || !body.idempotencyKey || !body.requestHash) return reply.code(400).send({ code: 'INVALID_INPUT' });
  // In-memory storage cannot verify ComfyUI inventory proof: refuse comfy jobs on
  // the low-level path as well, mirroring the Director guard.
  if (!('jobs' in attempts) && (body.adapterId ?? 'llama.cpp') === 'comfyui') return reply.code(501).send({ code: 'COMFY_STORAGE_REQUIRED' });
  const key = `${body.shotId}:${body.idempotencyKey}`;
  const prior = byKey.get(key);
  if (prior) { if (prior.requestHash !== body.requestHash || prior.planHash !== body.planHash) return reply.code(409).send({ code: 'IDEMPOTENCY_CONFLICT' }); return { jobId: prior.id, replayed: true, state: prior.state }; }
  const job: Job = { id: randomUUID(), shotId: body.shotId, planHash: body.planHash, requestHash: body.requestHash,
    state: 'awaiting_approval', createdAt: new Date().toISOString(),
    ...(body.adapterId !== undefined ? { adapterId:body.adapterId } : {}),
    ...(body.plan !== undefined ? { plan:structuredClone(body.plan) } : {}) };
  jobs.set(job.id, job); byKey.set(key, job); return reply.code(201).send({ jobId: job.id, replayed: false, state: job.state });
});
app.post<{ Params: { id: string }; Body: { planHash: string; actor: string; retryBudget?: number } }>('/v1/jobs/:id/approve', async (request, reply) => {
  if ('jobs' in attempts && 'approve' in (attempts as any).jobs) {
    try { return await (attempts as any).jobs.approve(request.params.id, request.body?.planHash, request.body?.actor, request.body?.retryBudget ?? 0); }
    catch (e) { const code=(e as Error).message; return reply.code(code==='NOT_FOUND'?404:code==='INVALID_STATE'||code==='APPROVAL_REQUIRED'||code==='COMFY_REQUIREMENTS_UNKNOWN'?409:400).send({code}); }
  }
  const job = jobs.get(request.params.id); if (!job) return reply.code(404).send({ code: 'NOT_FOUND' }); if (job.state !== 'awaiting_approval') return reply.code(409).send({ code: 'INVALID_STATE' }); if (job.planHash !== request.body.planHash || !request.body.actor) return reply.code(409).send({ code: 'APPROVAL_REQUIRED' }); job.state = 'queued'; return { jobId: job.id, state: job.state };
});
app.post<{ Params: { id: string } }>('/v1/jobs/:id/cancel', async (request, reply) => { const job = jobs.get(request.params.id); if (!job) return reply.code(409).send({ code: 'INVALID_STATE' }); if (job.state === 'succeeded' || job.state === 'failed' || job.state === 'reconciling' || job.state === 'cancelled') return reply.code(409).send({ code: 'INVALID_STATE' }); job.state = 'cancelled'; return { jobId: job.id, state: job.state }; });
app.post<{ Params: { id: string }; Body: { actor: string } }>('/v1/jobs/:id/retry', async (request, reply) => { if (!('jobs' in attempts) || !('retry' in (attempts as any).jobs)) return reply.code(501).send({code:'RETRY_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).jobs.retry(request.params.id, request.body?.actor); } catch (e) { const code=(e as Error).message; return reply.code(code==='NOT_FOUND'?404:code==='INVALID_STATE'||code==='RETRY_BUDGET_EXHAUSTED'||code==='COMFY_REQUIREMENTS_UNKNOWN'?409:400).send({code}); } });
app.post<{ Params: { id: string } }>('/v1/jobs/:id/claim', async (request, reply) => { const job = jobs.get(request.params.id); if (!job || job.state !== 'queued') return reply.code(409).send({ code: 'INVALID_STATE' }); try { const attempt = (attempts as InMemoryAttemptRepository).claim(job.id); job.state = 'leased'; return { attemptId: attempt.id, fencingToken: attempt.fencingToken }; } catch (e) { return reply.code(409).send({ code: (e as Error).message }); } });
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; sequence: number } }>('/v1/attempts/:attemptId/heartbeat', async (request, reply) => { try { const a = await attempts.heartbeat(request.params.attemptId, request.body.fencingToken, request.body.sequence); const job = 'jobs' in attempts ? await (attempts as any).jobs.get((a as any).job_id) : jobs.get((a as any).jobId); if (attempts instanceof InMemoryAttemptRepository && job?.state === 'leased') job.state = 'running'; return { attemptId: a.id, state: job?.state ?? a.state, sequence: (a as any).heartbeat_seq ?? (a as any).heartbeatSeq }; } catch (e) { return reply.code(409).send({ code: (e as Error).message }); } });
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; manifest?: unknown } }>('/v1/attempts/:attemptId/commit', async (request, reply) => { try {
  if (attempts instanceof InMemoryAttemptRepository) {
    const attempt = attempts.get(request.params.attemptId, request.body.fencingToken);
    const job = jobs.get(attempt.jobId);
    if (!job || !['leased', 'running'].includes(job.state)) throw new Error('INVALID_STATE');
    const completed = attempts.commit(request.params.attemptId, request.body.fencingToken, request.body.manifest ?? {});
    job.state = 'succeeded';
    return { attemptId: completed.id, state: completed.state, manifest: request.body.manifest ?? {} };
  }
  const a = await attempts.commit(request.params.attemptId, request.body.fencingToken, request.body.manifest ?? {});
  return { attemptId: a.id, state: a.state, manifest: request.body.manifest ?? {} };
} catch (e) { return reply.code(409).send({ code: (e as Error).message }); } });
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; error?: unknown } }>('/v1/attempts/:attemptId/cancel', async (request, reply) => { if (!('fail' in attempts)) return reply.code(501).send({code:'ATTEMPT_FAILURE_STORAGE_UNAVAILABLE'}); try {
    if (attempts instanceof InMemoryAttemptRepository) {
      const attempt = attempts.get(request.params.attemptId, request.body.fencingToken);
      const job = jobs.get(attempt.jobId);
      if (!job) throw new Error('INVALID_STATE');
      if (job.state === 'cancelled') {
        attempts.cancel(request.params.attemptId, request.body.fencingToken);
        return { attemptId: attempt.id, jobId: job.id, state:'cancelled' };
      }
      if (!['leased','running'].includes(job.state)) throw new Error('INVALID_STATE');
      const result = attempts.fail(request.params.attemptId, request.body.fencingToken, request.body.error ?? 'worker failure');
      job.state = 'failed';
      return result;
    }
    return await (attempts as any).fail(request.params.attemptId, request.body.fencingToken, request.body.error ?? 'worker failure');
  } catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; error?: unknown; externalRunId?: string } }>('/v1/attempts/:attemptId/unknown', async (request, reply) => { if (!('markUnknown' in attempts)) return reply.code(501).send({code:'ATTEMPT_RECONCILE_STORAGE_UNAVAILABLE'}); try {
  if (attempts instanceof InMemoryAttemptRepository) {
    const attempt = attempts.get(request.params.attemptId, request.body.fencingToken);
    const job = jobs.get(attempt.jobId);
    if (!job || !['leased', 'running'].includes(job.state)) throw new Error('INVALID_STATE');
    const result = attempts.markUnknown(request.params.attemptId, request.body.fencingToken, request.body.error ?? 'external submit outcome unknown', request.body.externalRunId);
    job.state = 'reconciling';
    return result;
  }
  return await attempts.markUnknown(request.params.attemptId, request.body.fencingToken, request.body.error ?? 'external submit outcome unknown', request.body.externalRunId);
} catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
// Backend receipt: persist the backend-issued run ID for a live attempt under
// the same fencing token. Storage without recordExternalRunId (including the
// in-memory repository) must answer 501 instead of pretending success.
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; externalRunId?: unknown } }>('/v1/attempts/:attemptId/receipt', async (request, reply) => {
  if (!('recordExternalRunId' in attempts)) return reply.code(501).send({ code: 'RECEIPT_STORAGE_UNAVAILABLE' });
  const body = request.body;
  const externalRunId = typeof body?.externalRunId === 'string' ? body.externalRunId : undefined;
  if (!Number.isSafeInteger(body?.fencingToken) || externalRunId === undefined || !externalRunId.trim() || externalRunId.length > 512) {
    return reply.code(400).send({ code: 'INVALID_EXTERNAL_RUN_ID' });
  }
  try {
    const result = await (attempts as any).recordExternalRunId(request.params.attemptId, body.fencingToken, externalRunId);
    return reply.code(200).send(result);
  } catch (error) {
    const code = (error as Error).message;
    if (code === 'INVALID_EXTERNAL_RUN_ID') return reply.code(400).send({ code });
    if (code === 'FENCING_REJECTED_OR_INVALID_STATE') return reply.code(409).send({ code });
    // Unexpected storage/infrastructure failures must not masquerade as a
    // definitive fencing conflict: log without exposing IDs or secrets and let
    // Fastify surface a generic 500 so callers can retry safely.
    request.log.error('receipt storage failure');
    return reply.code(500).send({ code: 'RECEIPT_STORAGE_ERROR' });
  }
});
app.post('/v1/admin/reconcile', async (_request, reply) => { if (!('reconcileExpired' in attempts)) return reply.code(501).send({code:'RECONCILE_STORAGE_UNAVAILABLE'}); return (attempts as any).reconcileExpired(); });
// Claim-gate admin surface. Runs after the global bearer preHandler; on top of
// it a separate local secret QWEN_CLAIM_GATE_TOKEN must arrive in the
// x-qwen-gate-token header. Missing/empty env -> 503 before any gate access;
// wrong/absent header -> 403 before any DB call. Secrets are compared with
// timingSafeEqual over Buffers of equal length and are never logged, returned,
// or truncated. The actor label is an operator-supplied marker, not a verified
// identity. Pausing the gate stops only NEW attempt inserts; producers and
// already-active tasks keep running.
function claimGateAuthorized(request: any, reply: any): boolean {
  const configured = process.env.QWEN_CLAIM_GATE_TOKEN;
  if (!configured) { reply.code(503).send({ code: 'CLAIM_GATE_ADMIN_UNCONFIGURED' }); return false; }
  const supplied = request.headers['x-qwen-gate-token'];
  if (typeof supplied !== 'string') { reply.code(403).send({ code: 'FORBIDDEN' }); return false; }
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  const targetBuffer = Buffer.from(configured, 'utf8');
  if (suppliedBuffer.length !== targetBuffer.length || !timingSafeEqual(suppliedBuffer, targetBuffer)) { reply.code(403).send({ code: 'FORBIDDEN' }); return false; }
  return true;
}
app.get('/v1/admin/claim-gate', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('getClaimGate' in attempts)) return reply.code(501).send({ code: 'CLAIM_GATE_STORAGE_UNAVAILABLE' });
  try { return await (attempts as any).getClaimGate(); }
  catch (error) {
    const message = (error as Error).message;
    if (message === 'GATE_OPERATOR_UNCONFIGURED') return reply.code(503).send({ code: 'GATE_OPERATOR_UNCONFIGURED' });
    if (message === 'GATE_SECURITY_UNSAFE') return reply.code(503).send({ code: 'GATE_SECURITY_UNSAFE' });
    if (message === 'CLAIM_GATE_MISSING') return reply.code(503).send({ code: 'CLAIM_GATE_MISSING' });
    request.log.error('claim gate read failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});
app.post<{ Body: { paused?: unknown; actor?: unknown; requestId?: unknown } }>('/v1/admin/claim-gate', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('setClaimGate' in attempts)) return reply.code(501).send({ code: 'CLAIM_GATE_STORAGE_UNAVAILABLE' });
  const body = request.body as Record<string, unknown> | undefined;
  // Strict shape check before the repository call: no coercion, no trimming.
  // The actor value is passed through verbatim as an unverified operator label.
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.paused !== 'boolean'
      || typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 128
      || typeof body.requestId !== 'string') return reply.code(400).send({ code: 'INVALID_CLAIM_GATE_REQUEST' });
  try { return await (attempts as any).setClaimGate(body); }
  catch (error) {
    const message = (error as Error).message;
    if (message === 'GATE_OPERATOR_UNCONFIGURED') return reply.code(503).send({ code: 'GATE_OPERATOR_UNCONFIGURED' });
    if (message === 'GATE_SECURITY_UNSAFE') return reply.code(503).send({ code: 'GATE_SECURITY_UNSAFE' });
    if (message === 'INVALID_CLAIM_GATE_REQUEST') return reply.code(400).send({ code: 'INVALID_CLAIM_GATE_REQUEST' });
    if (message === 'IDEMPOTENCY_CONFLICT') return reply.code(409).send({ code: 'IDEMPOTENCY_CONFLICT' });
    if (message === 'CLAIM_GATE_MISSING') return reply.code(503).send({ code: 'CLAIM_GATE_MISSING' });
    request.log.error('claim gate write failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});
// Intake-gate admin surface (migration 029), mirroring the claim-gate contract.
// Runs after the global bearer preHandler; on top of it the SAME local secret
// QWEN_CLAIM_GATE_TOKEN must arrive in the x-qwen-gate-token header (claimGateAuthorized).
// Missing/empty env -> 503 before any gate access; wrong/absent header -> 403 before any
// repository call. The intake gate only blocks NEW inserts into jobs/approvals and queue
// transitions; it never touches already-accepted work. Secrets are compared with
// timingSafeEqual over Buffers of equal length and are never logged or returned.
app.get('/v1/admin/intake-gate', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('getIntakeGate' in attempts)) return reply.code(501).send({ code: 'INTAKE_GATE_STORAGE_UNAVAILABLE' });
  try { return await (attempts as any).getIntakeGate(); }
  catch (error) {
    const message = (error as Error).message;
    if (message === 'GATE_OPERATOR_UNCONFIGURED') return reply.code(503).send({ code: 'GATE_OPERATOR_UNCONFIGURED' });
    if (message === 'GATE_SECURITY_UNSAFE') return reply.code(503).send({ code: 'GATE_SECURITY_UNSAFE' });
    if (message === 'INTAKE_GATE_MISSING') return reply.code(503).send({ code: 'INTAKE_GATE_MISSING' });
    request.log.error('intake gate read failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});
app.post<{ Body: { paused?: unknown; actor?: unknown; requestId?: unknown } }>('/v1/admin/intake-gate', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('setIntakeGate' in attempts)) return reply.code(501).send({ code: 'INTAKE_GATE_STORAGE_UNAVAILABLE' });
  const body = request.body as Record<string, unknown> | undefined;
  // Strict shape check before the repository call: no coercion, no trimming.
  // The actor value is passed through verbatim as an unverified operator label.
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || typeof body.paused !== 'boolean'
      || typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 128
      || typeof body.requestId !== 'string') return reply.code(400).send({ code: 'INVALID_INTAKE_GATE_REQUEST' });
  try { return await (attempts as any).setIntakeGate(body); }
  catch (error) {
    const message = (error as Error).message;
    if (message === 'GATE_OPERATOR_UNCONFIGURED') return reply.code(503).send({ code: 'GATE_OPERATOR_UNCONFIGURED' });
    if (message === 'GATE_SECURITY_UNSAFE') return reply.code(503).send({ code: 'GATE_SECURITY_UNSAFE' });
    if (message === 'INVALID_INTAKE_GATE_REQUEST') return reply.code(400).send({ code: 'INVALID_INTAKE_GATE_REQUEST' });
    if (message === 'IDEMPOTENCY_CONFLICT') return reply.code(409).send({ code: 'IDEMPOTENCY_CONFLICT' });
    if (message === 'INTAKE_GATE_MISSING') return reply.code(503).send({ code: 'INTAKE_GATE_MISSING' });
    request.log.error('intake gate write failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});
// Drain-snapshot admin surface: read-only database snapshot for drain readiness.
// Same auth chain as intake-gate: global bearer preHandler + claimGateAuthorized.
// Returns a point-in-time snapshot of gate states, job/attempt counts, and unknown
// attempt breakdowns. No writes, no external calls, no ready/safeToStop verdict.
app.get('/v1/admin/drain-snapshot', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('getDrainSnapshot' in attempts)) return reply.code(501).send({ code: 'DRAIN_SNAPSHOT_STORAGE_UNAVAILABLE' });
  try {
    const snapshot = await (attempts as any).getDrainSnapshot();
    reply.header('cache-control', 'no-store');
    return snapshot;
  } catch (error) {
    if ((error as Error).message === 'GATE_OPERATOR_UNCONFIGURED') return reply.code(503).send({ code: 'GATE_OPERATOR_UNCONFIGURED' });
    if ((error as Error).message === 'GATE_SECURITY_UNSAFE') return reply.code(503).send({ code: 'GATE_SECURITY_UNSAFE' });
    request.log.error('drain snapshot read failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});

// Unknown-attempts admin surface: read-only paginated listing of attempts stuck in
// 'unknown' state. Same auth chain as other admin routes: global bearer preHandler +
// claimGateAuthorized. Strict query validation before any repository call. No writes,
// no external calls, no raw exception details or secrets in logs or responses.
app.get<{ Querystring: { limit?: string; cursor?: string } }>('/v1/admin/unknown-attempts', async (request, reply) => {
  if (!claimGateAuthorized(request, reply)) return reply;
  if (!('listUnknownAttempts' in attempts)) return reply.code(501).send({ code: 'ATTEMPT_STORAGE_UNAVAILABLE' });

  // Strict limit validation: must be absent or a plain decimal integer string 1..100.
  // No signs, spaces, decimals, arrays, or empty strings.
  const rawLimit = request.query.limit;
  let limit = 50;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'string' || !/^[0-9]{1,3}$/.test(rawLimit)) {
      return reply.code(400).send({ code: 'INVALID_LIMIT' });
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return reply.code(400).send({ code: 'INVALID_LIMIT' });
    }
  }

  // Strict cursor validation: must be absent or a UUID string (8-4-4-4-12 hex).
  const rawCursor = request.query.cursor;
  let cursor: string | null = null;
  if (rawCursor !== undefined) {
    if (typeof rawCursor !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawCursor)) {
      return reply.code(400).send({ code: 'INVALID_CURSOR' });
    }
    cursor = rawCursor;
  }

  try {
    const result = await (attempts as any).listUnknownAttempts(limit, cursor);
    reply.header('cache-control', 'no-store');
    return result;
  } catch (error) {
    request.log.error('unknown attempts read failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  }
});

app.post<{ Params: { attemptId: string }; Body: { decision: 'success'|'failed'; actor: string; manifest?: unknown } }>('/v1/attempts/:attemptId/reconcile', async (request, reply) => { if (!('resolveUnknown' in attempts)) return reply.code(501).send({code:'RECONCILE_STORAGE_UNAVAILABLE'}); try { return await (attempts as any).resolveUnknown(request.params.attemptId,request.body.decision,request.body.actor,request.body.manifest ?? {}); } catch (e) { return reply.code(409).send({code:(e as Error).message}); } });
app.get<{ Params: { attemptId: string } }>('/v1/attempts/:attemptId/manifest', async (request, reply) => {
  if (!('getManifest' in attempts)) return reply.code(501).send({ code: 'MANIFEST_STORAGE_UNAVAILABLE' });
  const manifest = await (attempts as any).getManifest(request.params.attemptId);
  return manifest ?? reply.code(404).send({ code: 'NOT_FOUND' });
});
app.post<{ Params: { attemptId: string }; Body: { fencingToken: number; logicalName: string; sha256: string; mimeType: string; contentBase64: string } }>('/v1/attempts/:attemptId/assets', async (request, reply) => {
  if (!('uploadAsset' in attempts)) return reply.code(501).send({ code: 'ASSET_STORAGE_UNAVAILABLE' });
  const body = request.body;
  try {
    if (!body || !Number.isSafeInteger(body.fencingToken) || typeof body.contentBase64 !== 'string' || typeof body.sha256 !== 'string' || typeof body.mimeType !== 'string') throw new Error('INVALID_INPUT');
    const bytes = Buffer.from(body.contentBase64, 'base64');
    if (bytes.length > maxOutputBytes) throw new Error('ASSET_OUTPUT_TOO_LARGE');
    if (attempts instanceof InMemoryAttemptRepository) {
      const attempt = attempts.get(request.params.attemptId, body.fencingToken);
      const job = jobs.get(attempt.jobId);
      if (!job || !['leased','running'].includes(job.state)) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
    }
    const result = await (attempts as any).uploadAsset(request.params.attemptId, body.fencingToken, body.logicalName, bytes, body.sha256, body.mimeType, assetStorage);
    return reply.code(201).send(result);
  } catch (error) { const code = (error as Error).message; return reply.code(code === 'INVALID_INPUT' || code === 'SHA256_MISMATCH' || code === 'ASSET_OUTPUT_TOO_LARGE' ? 400 : code.startsWith('FENCING_') || code === 'ASSET_BINDING_CONFLICT' ? 409 : 500).send({ code }); }
});
// : экспорт аниматика в Solar-блокинг (PNG-поток → mp4 через ffmpeg).
// Маршрут авторизуется обычным глобальным preHandler; БД не использует.
registerAnimaticExportRoute(app);
// : /v1/storyboard/* — интеграция Storyboard Agent (мост
// scripts/storyboard_bridge.py, данные вне Git). Авторизация — глобальный
// Bearer-препроцессор; БД не используется, кроме проверки projectId.
// Адаптер реальной очереди Director (подготовка планов/серии, импорт готовых
// тейков). Без PostgreSQL-хранилища адаптера нет — маршруты честно отвечают
// 503 STORYBOARD_DIRECTOR_UNAVAILABLE.
const storyboardDirector = ('jobs' in attempts && 'createScene' in attempts && 'createShot' in attempts && 'importAsset' in attempts && 'getAsset' in attempts && 'listAssets' in attempts) ? {
  getProject: async (projectId: string) => (attempts as any).getProject(projectId),
  createScene: async (projectId: string, title: string) => (attempts as any).createScene(projectId, title),
  createShot: async (sceneId: string, title: string, durationSeconds?: number) => (attempts as any).createShot(sceneId, title, durationSeconds),
  importAsset: async (logicalName: string, bytes: Buffer, sha256: string, mimeType: string, actor: string) => (attempts as any).importAsset(logicalName, bytes, sha256, mimeType, actor, assetStorage),
  attachProjectAsset: ('attachProjectAsset' in attempts) ? async (projectId: string, assetVersionId: string, role: string, logicalName: string, actor: string) => (attempts as any).attachProjectAsset(projectId, assetVersionId, role, logicalName, actor) : undefined,
  createDirectorJob: async (body: Record<string, unknown>) => (attempts as any).jobs.createDirector(body),
  getJob: async (jobId: string) => (attempts as any).jobs.get(jobId),
  getAsset: async (assetVersionId: string) => (attempts as any).getAsset(assetVersionId),
  listAssets: async (projectId: string) => (attempts as any).listAssets(projectId),
  readAssetBytes: async (storageKey: string, maxBytes: number) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const stream = await assetStorage.openRead(storageKey) as AsyncIterable<Uint8Array>;
    for await (const chunk of stream) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new Error('ASSET_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  },
} : undefined;
registerStoryboardRoutes(app, {
  getProject: ('getProject' in attempts) ? async (projectId: string) => (attempts as any).getProject(projectId) : undefined,
  director: storyboardDirector,
});
if (process.env.QWEN_API_AUTOSTART === 'true') {
  const host = process.env.QWEN_API_HOST ?? '127.0.0.1';
  if (!process.env.QWEN_API_TOKEN && !['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('QWEN_API_TOKEN_REQUIRED_FOR_NON_LOOPBACK');
  app.listen({ host, port: Number(process.env.QWEN_API_PORT ?? 4310) });
}
