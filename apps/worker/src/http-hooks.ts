import { isDeepStrictEqual } from 'node:util';
import { ExternalRunUnknownError, type AttemptContext, type ExecutionHooks, type Receipt } from './executor.js';

/** Bound the reconciliation GET so a hung endpoint cannot hold the lease forever. */
const MANIFEST_PROOF_TIMEOUT_MS = 10_000;

/** API-backed hooks keep fencing enforcement in the coordinator. */
export class HttpExecutionHooks implements ExecutionHooks {
  constructor(private readonly apiBaseUrl: string, private readonly apiToken?: string) {}
  private headers() { const headers: Record<string,string> = {'content-type':'application/json'}; if (this.apiToken) headers.authorization=`Bearer ${this.apiToken}`; return headers; }
  private url(ctx: AttemptContext) { return `${this.apiBaseUrl}/v1/attempts/${ctx.attemptId}`; }
  async heartbeat(ctx: AttemptContext, sequence: number) {
    const r = await fetch(`${this.url(ctx)}/heartbeat`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ fencingToken: ctx.fencingToken, sequence }) });
    if (r.status === 409) throw new ExternalRunUnknownError('HEARTBEAT_FAILED_409');
    if (!r.ok) throw new Error(`HEARTBEAT_FAILED_${r.status}`);
    const state = (await r.json().catch(() => ({}))) as { state?: string };
    if (state.state === 'cancel_requested' || state.state === 'cancelled') throw new Error('CANCELLED');
  }
  async commit(ctx: AttemptContext, output: unknown) {
    const candidate = output && typeof output === 'object' ? output as Record<string, unknown> : {};
    const rawOutputs = Array.isArray(candidate.outputs) ? candidate.outputs : [];
    const outputs = [];
    for (const raw of rawOutputs) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.contentBase64 !== 'string') { outputs.push(item); continue; }
      const bytes = Uint8Array.from(Buffer.from(item.contentBase64, 'base64'));
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
      const upload = await fetch(`${this.url(ctx)}/assets`, { method:'POST', headers:this.headers(), body: JSON.stringify({ fencingToken:ctx.fencingToken, logicalName:item.logicalName, mimeType:item.mimeType ?? 'application/octet-stream', sha256, contentBase64:item.contentBase64 }) });
      if (!upload.ok) {
        if (upload.status === 409) console.error(`[worker] unregistered CAS candidate job=${ctx.jobId} attempt=${ctx.attemptId} sha256=${sha256}`);
        throw new Error(`ASSET_UPLOAD_FAILED_${upload.status}`);
      }
      const asset = await upload.json() as { assetVersionId:string };
      const { contentBase64: _content, ...descriptor } = item;
      outputs.push({ ...descriptor, assetVersionId: asset.assetVersionId, sha256 });
    }
    const manifest = rawOutputs.length ? { ...candidate, outputs } : output;
    // Serialize once: this exact JSON body is what the API stores and what the
    // reconciliation GET must be compared against.
    const commitBody = JSON.stringify({ fencingToken: ctx.fencingToken, manifest });
    let r: Response;
    try {
      r = await fetch(`${this.url(ctx)}/commit`, { method: 'POST', headers: this.headers(), body: commitBody });
    } catch (error) {
      // The POST may have reached the API and been persisted before the ack was
      // lost. Prove delivery via the manifest GET instead of failing or retrying;
      // without proof the outcome stays ambiguous and routes to unknown/reconciliation.
      if (await this.manifestMatches(ctx, commitBody)) return;
      throw new ExternalRunUnknownError(`COMMIT_POST_UNREACHABLE_${error instanceof Error ? error.message : String(error)}`);
    }
    if (!r.ok) {
      // 4xx errors are explicit rejections and stay failures.
      if (r.status < 500) throw new Error(`COMMIT_FAILED_${r.status}`);
      // 5xx: the commit may have persisted before the ack was lost.
      if (await this.manifestMatches(ctx, commitBody)) return;
      throw new ExternalRunUnknownError(`COMMIT_POST_UNREACHABLE_${r.status}`);
    }
  }
  /** GET the persisted manifest for exactly this attempt and compare it to the JSON actually POSTed. */
  private async manifestMatches(ctx: AttemptContext, postedBody: string): Promise<boolean> {
    try {
      const response = await fetch(`${this.url(ctx)}/manifest`, { headers: this.headers(), signal: AbortSignal.timeout(MANIFEST_PROOF_TIMEOUT_MS) });
      if (!response.ok) return false;
      const stored = await response.json() as { manifest?: unknown };
      // Only accept an explicit stored manifest property; a bare object body is not proof.
      if (!stored || typeof stored !== 'object' || !('manifest' in stored)) return false;
      // JSON.parse drops undefined-valued keys, so this matches the POSTed shape
      // without re-stringifying large manifests on the normal path.
      const posted = JSON.parse(postedBody) as { manifest?: unknown };
      return isDeepStrictEqual(stored.manifest, posted.manifest);
    } catch { return false; }
  }
  async fail(ctx: AttemptContext, error: unknown) {
    let response: Response;
    try {
      response = await fetch(`${this.url(ctx)}/cancel`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ fencingToken: ctx.fencingToken, error: String(error) }), signal: AbortSignal.timeout(10_000) });
    } catch (error_) {
      // The POST may have reached the API before the ack was lost; without proof the
      // outcome stays ambiguous and routes to unknown instead of a false success.
      throw new ExternalRunUnknownError(`FAILURE_REPORT_UNREACHABLE_${error_ instanceof Error ? error_.message : String(error_)}`);
    }
    if (response.status === 409) throw new ExternalRunUnknownError('FAILURE_REPORT_REJECTED_409');
    if (!response.ok) {
      // 5xx: the report may have persisted before the ack was lost.
      if (response.status >= 500) throw new ExternalRunUnknownError(`FAILURE_REPORT_UNREACHABLE_${response.status}`);
      // Other 4xx are explicit rejections and stay failures.
      throw new Error(`FAILURE_REPORT_FAILED_${response.status}`);
    }
  }
  async unknown(ctx: AttemptContext, error: unknown, receipt?: Receipt) {
    // Bound the POST so a hung connection cannot hold execute() forever; the request
    // is not retried and the error is not swallowed — it propagates to the caller.
    const response = await fetch(`${this.url(ctx)}/unknown`, { method:'POST', headers:this.headers(), body:JSON.stringify({ fencingToken:ctx.fencingToken, error:String(error), ...(receipt?.externalRunId ? { externalRunId:receipt.externalRunId } : {}) }), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`UNKNOWN_SUBMIT_RECORD_FAILED_${response.status}`);
  }
  /** Persist the backend-issued run ID for an attempt under its fencing token. */
  async saveReceipt(ctx: AttemptContext, receipt: Receipt) {
    const body = JSON.stringify({ fencingToken: ctx.fencingToken, externalRunId: receipt.externalRunId });
    let lastError: unknown;
    // At most one retry, only on transport loss or 5xx. The body and token are
    // identical across attempts so the API can deduplicate by ID.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(`${this.url(ctx)}/receipt`, { method:'POST', headers:this.headers(), body, signal: AbortSignal.timeout(10_000) });
        if (response.status === 200) return; // confirmed persistence
        // 501: explicit unsupported API — handle before the generic 5xx branch so
        // it never retries with a second POST. Route to unknown after one POST.
        if (response.status === 501) throw new ExternalRunUnknownError('RECEIPT_UNSUPPORTED_501', receipt.externalRunId);
        if (response.status >= 500) { lastError = new Error(`RECEIPT_SAVE_${response.status}`); continue; }
        // 4xx: explicit rejection, no retry. Do not treat as proof that external
        // generation is absent — route to unknown instead. (501 handled above.)
        throw new ExternalRunUnknownError(`RECEIPT_REJECTED_${response.status}`, receipt.externalRunId);
      } catch (error) {
        if (error instanceof ExternalRunUnknownError) throw error;
        lastError = error; // transport loss or timeout: retry once with same body
      }
    }
    // Two consecutive failures: persistence unconfirmed, route to unknown. Do not
    // leak raw exception messages (may contain sensitive data); use a stable code.
    throw new ExternalRunUnknownError('RECEIPT_SAVE_UNCONFIRMED', receipt.externalRunId);
  }
}
