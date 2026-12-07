export interface WorkerConfig { apiBaseUrl: string; nodeId: string; pollMs?: number; apiToken?: string; currentComfyProbeId?: () => string | undefined; }
export type ClaimedJob = { jobId: string; attemptId: string; fencingToken: number; planHash: string; approvedPlanHash?: string; adapterId?: string; plan?: Record<string, unknown>; requiredCapabilities?: Record<string, unknown>; receiptPersistenceVersion?: number };
export type Executor = (job: ClaimedJob) => Promise<void>;

export class WorkerAttemptExecutionError extends Error {
  constructor(readonly jobId: string, readonly attemptId: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`WORKER_ATTEMPT_FAILED:${attemptId}:${detail}`, { cause });
    this.name = 'WorkerAttemptExecutionError';
  }
}

export class WorkerLoop {
  private stopped = false;
  constructor(private readonly config: WorkerConfig, private readonly executor?: Executor) {}
  stop(): void { this.stopped = true; }
  async runOnce(): Promise<'idle' | 'claimed'> {
    if (this.stopped) return 'idle';
    const headers: Record<string,string> = { 'content-type':'application/json' }; if (this.config.apiToken) headers.authorization=`Bearer ${this.config.apiToken}`;
    // Include the ComfyUI probe ID for claiming only when a successful, authenticated
    // registration/heartbeat has published one. A fresh boot starts with undefined.
    const comfyProbeId = this.config.currentComfyProbeId?.();
    const body: Record<string, unknown> = { nodeId: this.config.nodeId };
    if (comfyProbeId !== undefined) body.comfyProbeId = comfyProbeId;
    const response = await fetch(`${this.config.apiBaseUrl}/v1/worker/claim`, { method: 'POST', headers, body: JSON.stringify(body) });
    if (response.status === 204 || response.status === 404) return 'idle';
    if (!response.ok) throw new Error(`CLAIM_FAILED_${response.status}`);
    const job = await response.json() as ClaimedJob;
    if (this.executor) {
      try { await this.executor(job); }
      catch (error) { throw new WorkerAttemptExecutionError(job.jobId, job.attemptId, error); }
    }
    return 'claimed';
  }

  async run(signal?: AbortSignal): Promise<void> {
    while (!this.stopped && !signal?.aborted) {
      try {
        await this.runOnce();
      } catch (error) {
        // The API may restart independently; keep the worker alive and retry.
        if (this.stopped || signal?.aborted) break;
        if (error instanceof WorkerAttemptExecutionError) {
          const cause = error.cause;
          const detail = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
          console.error(`[worker] execution failed for job ${error.jobId}, attempt ${error.attemptId}: ${detail}`);
        } else {
          console.error(`[worker] claim failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!this.stopped && !signal?.aborted) await new Promise((resolve) => setTimeout(resolve, this.config.pollMs ?? 1000));
    }
  }
}
