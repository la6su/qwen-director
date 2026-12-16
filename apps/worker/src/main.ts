import { WorkerLoop } from './loop.js';
import { resolve as resolvePath } from 'node:path';
import { execute } from './executor.js';
import { HttpExecutionHooks } from './http-hooks.js';
import { LlamaCompletionExecutor, ComfyPromptExecutor, ComfyH3RefModExecutor, ComfyWorkbenchExecutor } from '@qwendirector/workflow-adapters/executors';
import { injectH3Inputs } from '@qwendirector/workflow-adapters/h3-profile';
import { comfyReferenceUploadTarget, uploadComfyReference } from '@qwendirector/workflow-adapters/comfy-upload';
import { applyImageExecution, type ImageExecution } from '@qwendirector/workflow-adapters/image-execution';
import { resolveWorkbenchPrompt } from './workbench-prompt.js';
import { cleanupComfyAttemptInputs } from './comfy-input-cleanup.js';
import { probeComfyInventory, h3FamilyHintFromClasses } from './comfy-inventory.js';
import { stageComfyReferenceToInput } from './comfy-input-stage.js';
import { bindWorkbenchImages, bindWorkbenchVideos, bindSolarBlockingInputs, validateSolarBlockingGraph, probeSolarBlockingVideo, assertSolarBlockingVideoProbe, assertSolarBlockingStagedFiles, assertSolarBlockingSteppeWeightOnDisk, digestWorkflow, collectSteppeModelNames, assertSteppeModelWeightsOnDisk } from '@qwendirector/workflow-adapters/workbench-catalog';

// Fail-closed local weight verification for every Steppe graph before submit:
// the ComfyUI Steppe extension downloads missing released models on demand,
// and QwenDirector must never depend on that. A graph carrying Steppe nodes
// requires an absolute QWEN_COMFY_MODELS_ROOT with every referenced weight on
// local disk. Runs after the solar-specific pinned checks so their rejection
// markers stay intact.
const assertSteppeWeightsBeforeSubmit = async (graph: Record<string, any>) => {
  const steppeModels = collectSteppeModelNames(graph);
  if (steppeModels.length === 0) return;
  const weightsRoot = process.env.QWEN_COMFY_MODELS_ROOT?.trim();
  if (!weightsRoot) throw new Error('STEPPE_WEIGHTS_ROOT_REQUIRED');
  await assertSteppeModelWeightsOnDisk(weightsRoot, steppeModels);
};

const apiBaseUrl = process.env.QWEN_API_BASE_URL ?? 'http://127.0.0.1:4310';
const configuredNodeId = process.env.QWEN_NODE_ID ?? 'local';
// Keep the convenient local name compatible with PostgreSQL's UUID node key.
const nodeId = configuredNodeId === 'local'
  ? '00000000-0000-4000-8000-000000000001'
  : configuredNodeId;
const pollMs = Number(process.env.QWEN_WORKER_POLL_MS ?? 1000);
const apiToken = process.env.QWEN_API_TOKEN;
const instanceId = process.env.QWEN_INSTANCE_ID ?? 'local-qwen';
const bootId = crypto.randomUUID();
const comfyUrl = process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188';
const optimizationNodes = ['MiniMaxH3MemoryEfficientSageAttentionPatch', 'ModelAttentionBackend',
  'MiniMaxLowVRAMAttention', 'EasyCache', 'LazyCache', 'LatentUpscale', 'LatentUpscaleBy'];
let currentComfyProbeId: string | undefined;
let registered = false;
let registrationAttempted = false;
let publishing = false;

const stageComfyReference = async (comfyUrl: string, bytes: Uint8Array, filename: string, type: 'image'|'audio'|'video', subfolder: string) => {
  const inputRoot = process.env.QWEN_COMFY_INPUT_ROOT?.trim();
  if (inputRoot) return stageComfyReferenceToInput(inputRoot, bytes, filename, subfolder);
  return uploadComfyReference(comfyUrl, bytes, filename, type, subfolder);
};

const apiHeaders = (): Record<string,string> => { const headers: Record<string,string> = {'content-type':'application/json'}; if (apiToken) headers.authorization=`Bearer ${apiToken}`; return headers; };
const hooks = new HttpExecutionHooks(apiBaseUrl, apiToken);
const worker = new WorkerLoop({ apiBaseUrl, nodeId, pollMs, apiToken, currentComfyProbeId: () => currentComfyProbeId }, async (job) => {
  const ctx = { jobId: job.jobId, attemptId: job.attemptId, fencingToken: job.fencingToken, planHash: job.planHash, plan: job.plan };
  let preserveComfyInputsForReconciliation = false;
  let executionStarted = false;
  let heartbeatSequence = 0;
  let heartbeatInFlight: Promise<void> | undefined;
  let leaseHeartbeat: ReturnType<typeof setInterval> | undefined;
  const pulseLease = () => {
    if (!leaseHeartbeat) return Promise.resolve();
    if (heartbeatInFlight) return heartbeatInFlight;
    heartbeatInFlight = hooks.heartbeat(ctx, ++heartbeatSequence).finally(() => { heartbeatInFlight = undefined; });
    return heartbeatInFlight;
  };
  const stopLeaseHeartbeat = () => {
    if (leaseHeartbeat) clearInterval(leaseHeartbeat);
    leaseHeartbeat = undefined;
  };
  const executionHooks = {
    heartbeat: () => pulseLease(),
    // Keep the lease heartbeat alive through hashing/uploads and the commit POST;
    // stopping it early could let the lease expire mid-commit. It is stopped in the
    // existing finally block once execution (including commit) has finished.
    commit: async (attempt: typeof ctx, output: unknown) => hooks.commit(attempt, output),
    fail: async (attempt: typeof ctx, error: unknown) => { stopLeaseHeartbeat(); return hooks.fail(attempt, error); },
    ...(hooks.unknown ? { unknown: async (attempt: typeof ctx, error: unknown, receipt?: { externalRunId: string }) => { stopLeaseHeartbeat(); return hooks.unknown!(attempt, error, receipt); } } : {}),
    // saveReceipt is always available via HttpExecutionHooks; pass it through so
    // execute() can persist the backend-issued run ID before polling when opted in.
    saveReceipt: async (attempt: typeof ctx, receipt: { externalRunId: string }) => hooks.saveReceipt(attempt, receipt),
  };
  leaseHeartbeat = setInterval(() => {
    void pulseLease().catch((error) => console.error(`[worker] lease heartbeat failed for job ${job.jobId}, attempt ${job.attemptId}: ${error instanceof Error ? error.message : String(error)}`));
  }, 15_000);
  try {
    await pulseLease();
    if (job.adapterId === 'llama.cpp') { executionStarted = true; await execute(ctx, new LlamaCompletionExecutor(process.env.QWEN_LLAMA_URL ?? 'http://127.0.0.1:8081'), executionHooks); }
    else if (job.adapterId === 'comfyui') {
      // Pre-submit guard: when the job requires receipt persistence, verify the claim
      // carries the capability marker before any external submit or staging. If absent
      // or a different value, fail explicitly without contacting ComfyUI.
      const requiresReceiptPersistence = (job.requiredCapabilities as Record<string, unknown> | undefined)?.receiptPersistenceVersion === 1;
      if (requiresReceiptPersistence && job.receiptPersistenceVersion !== 1) {
        throw new Error('RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE');
      }
      if (job.requiredCapabilities?.planIntegrityVersion === 1 && (!job.plan || job.approvedPlanHash !== job.planHash || digestWorkflow(job.plan) !== job.planHash)) throw new Error('IMAGE_EXECUTION_PLAN_HASH_MISMATCH');
      const profile = job.plan?.workflowProfile as any;
      if (!profile?.graph) throw new Error('MISSING_H3_WORKFLOW_PROFILE');
      const references = Array.isArray(job.plan?.references) ? job.plan.references as Array<{ assetVersionId:string; filename:string; type?:'image'|'audio'|'video'; role?:string }> : [];
      const workbenchKind = profile.boundary?.workbenchKind as 'actor'|'scene'|'prop'|'layout'|'image-edit'|'image-generate'|'refmod-create'|'video-enhance'|'solar-blocking'|undefined;
      const refmod = profile.boundary?.mode === 'refmod-i2v';
      const uploadable = workbenchKind
        ? references.filter((reference) => reference.type !== 'audio')
        : refmod ? references.filter((reference) => reference.type !== 'audio' && ['picture','set','layout'].includes(reference.role ?? 'picture')) : references;
      const refmodStagingFolder = workbenchKind === 'refmod-create' ? `qwendirector_refmods/${ctx.attemptId}` : '';
      const uploaded = await Promise.all(uploadable.map(async (reference, index) => {
        let assetResponse: Response;
        try {
          assetResponse = await fetch(`${apiBaseUrl}/v1/assets/${encodeURIComponent(reference.assetVersionId)}`, { headers: apiToken ? { authorization:`Bearer ${apiToken}` } : {} });
        } catch (error) {
          throw new Error(`QD_REFERENCE_FETCH_FAILED:${reference.assetVersionId}`, { cause: error });
        }
        if (!assetResponse.ok) throw new Error(`REFERENCE_ASSET_FETCH_${assetResponse.status}`);
        let assetBytes: ArrayBuffer;
        try {
          assetBytes = await assetResponse.arrayBuffer();
        } catch (error) {
          throw new Error(`QD_REFERENCE_STREAM_FAILED:${reference.assetVersionId}`, { cause: error });
        }
        const bytes = new Uint8Array(assetBytes);
        if (workbenchKind === 'refmod-create') {
          const extension = reference.filename.toLowerCase().match(/\.(png|jpe?g|webp)$/)?.[0] ?? '.png';
          return { type: 'image', file: await stageComfyReference(comfyUrl, bytes, `${String(index + 1).padStart(2, '0')}_reference${extension}`, 'image', refmodStagingFolder) };
        }
        const role = reference.role ?? 'picture';
        const target = comfyReferenceUploadTarget({ attemptId: ctx.attemptId, assetVersionId: reference.assetVersionId, role, index, filename: reference.filename });
        return { type: reference.type ?? 'image', role, file: await stageComfyReference(comfyUrl, bytes, target.filename, reference.type ?? 'image', target.subfolder) };
      }));
      if (workbenchKind) {
        if (!['actor','scene','prop','layout','image-edit','image-generate','refmod-create','video-enhance','solar-blocking'].includes(workbenchKind)) throw new Error('INVALID_WORKBENCH_KIND');
        const graph = structuredClone(profile.graph) as Record<string, any>;
        const imageExecution = job.plan?.imageExecution as ImageExecution | undefined;
        if (imageExecution !== undefined) applyImageExecution(graph, imageExecution);
        const refmodCreator = workbenchKind === 'refmod-create' ? Object.entries(graph).find(([, node]) => node?.class_type === 'H3RefModCreateFromFolder') : undefined;
        if (workbenchKind === 'refmod-create') {
          const referencesToStage = references.filter((reference) => (reference.type ?? 'image') === 'image');
          const uploadedImages = uploaded.filter((item) => item.type === 'image');
          if (!refmodCreator || !referencesToStage.length || referencesToStage.length !== uploadedImages.length) throw new Error('REFMOD_CREATE_REFERENCES_REQUIRED');
          if (uploadedImages.some(({ file }) => file.subfolder !== refmodStagingFolder)) throw new Error('REFMOD_CREATE_STAGING_INCOMPLETE');
          const creator = refmodCreator[1] as any;
          creator.inputs = { ...creator.inputs, folder: refmodStagingFolder, use_subfolders: false, use_folder_as_name: false, name: `qd_${ctx.jobId.replaceAll('-', '_')}_${ctx.attemptId.replaceAll('-', '_')}`, save: true, save_layout: 'bundle', subfolder: 'QwenDirector', description: String(job.plan?.prompt ?? '') };
        }
        const imageNodeIds = profile.referenceBindings?.imageNodeIds ?? Object.entries(graph).filter(([, node]) => node?.class_type === 'LoadImage').map(([id]) => id);
        const images = uploaded.filter((item) => item.type === 'image');
        // Solar blocking binds its first frame together with the structure video in
        // its own branch, so the generic image binding does not run for this kind.
        if (workbenchKind !== 'refmod-create' && workbenchKind !== 'solar-blocking') {
          bindWorkbenchImages(graph, imageNodeIds, images.map(({ file }) => file));
        }
        if (workbenchKind === 'video-enhance') {
          const videos = uploaded.filter((item) => item.type === 'video');
          const inputRoot = process.env.QWEN_COMFY_INPUT_ROOT?.trim();
          if (!inputRoot) throw new Error('VIDEO_ENHANCE_SHARED_INPUT_ROOT_REQUIRED');
          bindWorkbenchVideos(graph, profile.referenceBindings?.videoNodeIds ?? [], videos.map(({ file }) => ({ ...file, path: resolvePath(inputRoot, file.subfolder ?? '', file.name) })));
        }
        if (workbenchKind === 'solar-blocking') {
          // LoadVideo reads from the shared ComfyUI input root, so both references
          // are staged there with attempt-scoped names and bound as safe relative
          // paths. The real structure video must be exactly 158 frames at 24 fps;
          // it is probed with ffprobe before submit and never stretched or resampled.
          const videos = uploaded.filter((item) => item.type === 'video');
          const images = uploaded.filter((item) => item.type === 'image');
          const inputRoot = process.env.QWEN_COMFY_INPUT_ROOT?.trim();
          if (!inputRoot) throw new Error('SOLAR_BLOCKING_SHARED_INPUT_ROOT_REQUIRED');
          if (videos.length !== 1 || images.length !== 1) throw new Error('SOLAR_BLOCKING_REFERENCE_SET_INVALID');
          const videoNodeId = profile.referenceBindings?.videoNodeIds?.[0];
          const imageNodeId = profile.referenceBindings?.imageNodeIds?.[0];
          if (!videoNodeId || !imageNodeId) throw new Error('SOLAR_BLOCKING_REFERENCE_BINDING_REQUIRED');
          const relativeInput = (file: { name: string; subfolder?: string }) => file.subfolder ? `${file.subfolder}/${file.name}` : file.name;
          bindSolarBlockingInputs(graph, {
            videoNodeId,
            videoFile: relativeInput(videos[0].file),
            imageNodeId,
            imageFile: relativeInput(images[0].file),
          });
          // Both references must really be linked and loaded on disk before
          // submit: a video that never reached the shared input root cannot render.
          await assertSolarBlockingStagedFiles(inputRoot, [relativeInput(videos[0].file), relativeInput(images[0].file)]);
          const probe = await probeSolarBlockingVideo(resolvePath(inputRoot, videos[0].file.subfolder ?? '', videos[0].file.name));
          assertSolarBlockingVideoProbe(probe);
          // The local Steppe extension declares released catalog weights in object_info
          // even when the file is absent on disk, and a missing released model would
          // trigger a backend download. When a models root is configured, prove the
          // pinned 4step weight file exists before submit; never trust arbitrary names.
          const modelsRoot = process.env.QWEN_COMFY_MODELS_ROOT?.trim();
          if (modelsRoot) {
            const steppeNode = Object.values(graph).find((node: any) => node?.class_type === 'SteppeLoadUpscaler');
            await assertSolarBlockingSteppeWeightOnDisk(modelsRoot, steppeNode?.inputs?.model_name);
          }
        }
        for (const node of Object.values(graph) as any[]) {
          if (node?.class_type === 'SatoDiveH3Image') node.inputs = { ...node.inputs, prompt: String(job.plan?.prompt ?? '') };
          // Preserve a linked Qwen Image prompt (often the TextGenerate enhancer).
          // Replacing that connection with a string silently bypasses the user's graph.
          if (node?.class_type === 'TextEncodeQwenImage21' && !(Array.isArray(node.inputs?.prompt) && typeof node.inputs.prompt[0] === 'string')) {
            const prompt = resolveWorkbenchPrompt({ kind: workbenchKind, workflowPrompt: node.inputs?.prompt, directorPrompt: (job.plan as any)?.directorFields?.prompt, compiledPrompt: job.plan?.prompt });
            if (prompt) node.inputs = { ...node.inputs, prompt };
          }
          if (node?.class_type === 'TextGenerate') node.inputs = { ...node.inputs, prompt: String(job.plan?.prompt ?? '') };
          // MiniMax image-edit profiles use TextGenerateV2 to turn the assigned
          // references plus the shot instruction into the caption consumed by
          // MiniMaxH3ImageConditioning. Keep that prompt job-scoped: a static
          // profile prompt silently makes later edits repeat the old request.
          if ((workbenchKind === 'layout' || workbenchKind === 'image-edit') && node?.class_type === 'TextGenerateV2' && typeof node.inputs?.prompt === 'string') {
            const directorPrompt = (job.plan as any)?.directorFields?.prompt;
            const prompt = typeof directorPrompt === 'string' && directorPrompt.trim() ? directorPrompt : String(job.plan?.prompt ?? '');
            if (prompt.trim()) node.inputs = { ...node.inputs, prompt };
          }
          if (node?.class_type === 'H3RefModCreateFromFolder' && workbenchKind === 'refmod-create') node.inputs = { ...node.inputs, description: String(job.plan?.prompt ?? '') };
          // Solar blocking: the job brief owns prompt and seed on this path. Apply
          // them to every node that carries them. A linked input would substitute
          // foreign content for the job values — reject the substitution instead
          // of silently fixing or reusing it.
          if (workbenchKind === 'solar-blocking') {
            if (node?.class_type === 'SolarRendererConditioning' && Array.isArray(node.inputs?.prompt)) throw new Error('SOLAR_BLOCKING_PROMPT_SEED_SUBSTITUTION:prompt');
            if (node?.class_type === 'RandomNoise' && Array.isArray(node.inputs?.noise_seed)) throw new Error('SOLAR_BLOCKING_PROMPT_SEED_SUBSTITUTION:noise_seed');
            if (node?.class_type === 'SolarRendererModel' && Array.isArray(node.inputs?.seed)) throw new Error('SOLAR_BLOCKING_PROMPT_SEED_SUBSTITUTION:seed');
            if (node?.class_type === 'SteppeUpscaleLatent' && Array.isArray(node.inputs?.seed)) throw new Error('SOLAR_BLOCKING_PROMPT_SEED_SUBSTITUTION:steppe_seed');
            if (node?.class_type === 'SolarRendererConditioning' && typeof job.plan?.prompt === 'string') node.inputs = { ...node.inputs, prompt: String(job.plan.prompt) };
            if (typeof job.plan?.seed === 'number' && Number.isSafeInteger(job.plan.seed) && job.plan.seed >= 0) {
              if (node?.class_type === 'RandomNoise') node.inputs = { ...node.inputs, noise_seed: job.plan.seed };
              if (node?.class_type === 'SolarRendererModel') node.inputs = { ...node.inputs, seed: job.plan.seed };
              if (node?.class_type === 'SteppeUpscaleLatent') node.inputs = { ...node.inputs, seed: job.plan.seed };
            }
          }
          if (node?.class_type === 'SaveImage' || node?.class_type === 'SaveImageAdvanced' || node?.class_type === 'SaveVideo') node.inputs = { ...node.inputs, filename_prefix: `qwendirector/${job.jobId}` };
          if (imageExecution === undefined && workbenchKind === 'image-generate' && node?.class_type === 'EmptyLatentImage') node.inputs = { ...node.inputs, width: Number(job.plan?.width ?? node.inputs.width), height: Number(job.plan?.height ?? node.inputs.height) };
          if (imageExecution === undefined && workbenchKind === 'image-generate' && node?.class_type === 'KSampler' && typeof job.plan?.seed === 'number') node.inputs = { ...node.inputs, seed: job.plan.seed };
        }
        if (workbenchKind === 'solar-blocking') {
          // The graph going to submit must carry the job prompt and seed on every
          // node that consumes them; anything else means the application was bypassed.
          const solarNode = (classType: string) => Object.values(graph).find((node: any) => node?.class_type === classType);
          if (typeof job.plan?.prompt === 'string' && solarNode('SolarRendererConditioning')?.inputs?.prompt !== job.plan.prompt) throw new Error('SOLAR_BLOCKING_PROMPT_APPLY_FAILED');
          if (typeof job.plan?.seed === 'number' && Number.isSafeInteger(job.plan.seed) && job.plan.seed >= 0) {
            if (solarNode('RandomNoise')?.inputs?.noise_seed !== job.plan.seed || solarNode('SolarRendererModel')?.inputs?.seed !== job.plan.seed || solarNode('SteppeUpscaleLatent')?.inputs?.seed !== job.plan.seed) throw new Error('SOLAR_BLOCKING_SEED_APPLY_FAILED');
          }
          // Graph-level solar contract runs before the shared Steppe weight
          // check so graph rejections (incompatible/unpinned upscaler, wiring)
          // keep their own markers. The executor repeats this validation at
          // prepare time; the early call only reorders identical failures.
          validateSolarBlockingGraph(graph as Record<string, any>, {
            imageNodeIds: (profile.referenceBindings as any)?.imageNodeIds,
            videoNodeIds: (profile.referenceBindings as any)?.videoNodeIds,
            outputBindings: (profile.boundary as any)?.outputBindings,
          });
        }
        // Every Steppe graph verifies its local weights before submit; no path
        // here may trigger the extension's automatic model download. Solar
        // graphs reach this point only after their own graph-level rejections,
        // so dedicated markers stay intact; the pinned-weight check in the
        // solar section above runs earlier when a models root is configured.
        await assertSteppeWeightsBeforeSubmit(graph);
        executionStarted = true;
        await execute(ctx, new ComfyWorkbenchExecutor(comfyUrl, graph, workbenchKind, profile.boundary?.outputBindings), executionHooks, undefined, requiresReceiptPersistence ? { requireReceiptPersistence: true } : undefined);
        return;
      }
      const imageUploads = uploaded.filter((item) => item.type === 'image');
      if (profile.boundary?.mode === 'fl2va-i2v') imageUploads.sort((a, b) => (a.role === 'first-frame' ? 0 : a.role === 'last-frame' ? 1 : 2) - (b.role === 'first-frame' ? 0 : b.role === 'last-frame' ? 1 : 2));
      const graph = injectH3Inputs(profile, { prompt: String(job.plan?.prompt ?? ''), width: Number(job.plan?.width ?? 1280), height: Number(job.plan?.height ?? 720), length: Number(job.plan?.length ?? 56), seed: typeof job.plan?.seed === 'number' ? job.plan.seed : undefined, filenamePrefix: `qwendirector/${job.jobId}`, images: imageUploads.map((item) => item.file), audios: uploaded.filter((item) => item.type === 'audio').map((item) => item.file), videos: uploaded.filter((item) => item.type === 'video').map((item) => item.file) });
      // Non-workbench graphs can carry Steppe nodes too; verify local weights
      // before submit as well (fail-closed, never an automatic download).
      await assertSteppeWeightsBeforeSubmit(graph as Record<string, any>);
      executionStarted = true;
      await execute(ctx, refmod ? new ComfyH3RefModExecutor(comfyUrl, graph, profile.boundary.imageNodeIds ?? []) : new ComfyPromptExecutor(comfyUrl, graph), executionHooks, undefined, requiresReceiptPersistence ? { requireReceiptPersistence: true } : undefined);
    }
    else throw new Error(`UNSUPPORTED_ADAPTER:${job.adapterId ?? 'missing'}`);
  } catch (error) {
    stopLeaseHeartbeat();
    if ((error as { code?: string })?.code === 'EXTERNAL_SUBMIT_UNKNOWN') preserveComfyInputsForReconciliation = true;
    if (!executionStarted && !preserveComfyInputsForReconciliation) {
      try { await hooks.fail(ctx, error); }
      catch (failureError) { console.error(`[worker] could not record pre-submit failure for job ${job.jobId}, attempt ${job.attemptId}: ${failureError instanceof Error ? failureError.message : String(failureError)}`); }
    }
    throw error;
  } finally {
    stopLeaseHeartbeat();
    if (!preserveComfyInputsForReconciliation && job.adapterId === 'comfyui' && process.env.QWEN_COMFY_INPUT_ROOT) {
      try {
        const removed = await cleanupComfyAttemptInputs(ctx.attemptId);
        if (removed.length) console.info(`[worker] removed attempt-scoped ComfyUI inputs: ${removed.join(', ')}`);
      } catch (error) {
        console.error(`[worker] ComfyUI input cleanup failed for attempt ${ctx.attemptId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
});

async function publishInventory(): Promise<void> {
  if (publishing) return;
  publishing = true;
  try {
    const probe = await probeComfyInventory(comfyUrl);
    const inventory = probe.ok ? {
      version: 1, classes: probe.classes, backendId: probe.backendId,
      checkedAt: probe.checkedAt, probeId: probe.probeId,
    } : undefined;
    if (!inventory) currentComfyProbeId = undefined;
    const classes = inventory?.classes ?? [];
    const capabilities = {
      bootId, imageExecutionVersion: 1, planIntegrityVersion: 1, receiptPersistenceVersion: 1, modalities: ['text', 'image', 'video', 'audio'], adapters: ['llama.cpp', 'comfyui'],
      h3: h3FamilyHintFromClasses(classes), optimizationNodes: optimizationNodes.filter(name => classes.includes(name)),
      comfyInventory: inventory,
    };
    const path = registered ? `/v1/nodes/${nodeId}/heartbeat` : '/v1/nodes/register';
    // A lost registration response may already have committed. On retry,
    // only insert an absent row or refresh this boot, never replace its successor.
    const resumeOnly = !registered && registrationAttempted;
    registrationAttempted = true;
    const response = await fetch(apiBaseUrl + path, {
      method: 'POST', headers: apiHeaders(), signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({nodeId, instanceId, capabilities, ...(resumeOnly ? {resumeOnly} : {})}),
    });
    if (!response.ok) throw new Error(`publication returned HTTP ${response.status}`);
    registered = true;
    currentComfyProbeId = inventory?.probeId;
  } catch (error) {
    currentComfyProbeId = undefined;
    console.error('[worker] node inventory publication failed:', error instanceof Error ? error.message : String(error));
  } finally { publishing = false; }
}

await publishInventory();
const heartbeat = setInterval(() => { void publishInventory(); }, 15_000);
const stop = () => { clearInterval(heartbeat); worker.stop(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
await worker.run();
