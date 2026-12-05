import { createHash, randomUUID } from 'node:crypto';

export type Attempt = { id: string; jobId: string; fencingToken: number; heartbeatSeq: number; state: 'leased'|'running'|'succeeded'|'failed'|'cancelled'|'unknown'; errorDetail?: string };

export class InMemoryAttemptRepository {
  async ready() { return true; }
  private attempts = new Map<string, Attempt>();
  private assets = new Map<string, { id: string; sha256: string; mimeType: string; bytes: Buffer }>();
  private bindings = new Map<string, Map<string, string>>();
  private manifests = new Map<string, unknown>();
  private selected = new Map<string, { assetVersionId: string; actor: string }>();

  claim(jobId: string, _nodeId = 'local'): Attempt {
    const active = [...this.attempts.values()].find(a => a.jobId === jobId && ['leased', 'running', 'unknown'].includes(a.state));
    if (active) throw new Error('RESOURCE_BUSY');
    const token = Math.max(0, ...[...this.attempts.values()].filter(a => a.jobId === jobId).map(a => a.fencingToken)) + 1;
    const attempt = { id: `${jobId}-attempt-${token}`, jobId, fencingToken: token, heartbeatSeq: 0, state: 'leased' as const };
    this.attempts.set(attempt.id, attempt); return attempt;
  }
  heartbeat(id: string, token: number, sequence: number): Attempt { const a = this.require(id, token); if (!['leased','running'].includes(a.state)) throw new Error('INVALID_STATE'); if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('INVALID_HEARTBEAT_SEQUENCE'); if (sequence <= a.heartbeatSeq) throw new Error('STALE_HEARTBEAT'); a.heartbeatSeq = sequence; a.state = 'running'; return a; }
  commit(id: string, token: number, manifest: unknown = {}): Attempt {
    const attempt = this.require(id, token);
    if (!['leased','running'].includes(attempt.state)) throw new Error('INVALID_STATE');
    const snapshot = structuredClone(manifest);
    const candidate = snapshot && typeof snapshot === 'object' ? snapshot as Record<string, unknown> : {};
    const links = this.bindings.get(id);
    const outputs = Array.isArray(candidate.outputs) ? candidate.outputs.map((output) => {
      if (!output || typeof output !== 'object') return output;
      const item = output as Record<string, unknown>;
      const assetId = typeof item.logicalName === 'string' ? links?.get(item.logicalName) : undefined;
      return assetId ? { ...item, assetVersionId: assetId } : item;
    }) : undefined;
    this.manifests.set(id, outputs ? { ...candidate, outputs } : snapshot);
    attempt.state = 'succeeded';
    return attempt;
  }
  getManifest(id: string) {
    return this.manifests.has(id) ? { manifest: structuredClone(this.manifests.get(id)) } : null;
  }
  fail(id: string, token: number, error: unknown) {
    const attempt = this.require(id, token);
    if (!['leased','running'].includes(attempt.state)) throw new Error('INVALID_STATE');
    attempt.state = 'failed';
    attempt.errorDetail = String(error).slice(0, 4000);
    return { attemptId: id, jobId: attempt.jobId, state: 'failed', error: attempt.errorDetail };
  }
  uploadAsset(id: string, token: number, logicalName: string, bytes: Uint8Array, sha256: string, mimeType: string) {
    const attempt = this.require(id, token);
    if (!['leased','running'].includes(attempt.state)) throw new Error('FENCING_REJECTED_OR_INVALID_STATE');
    if (typeof logicalName !== 'string' || !logicalName || logicalName.length > 200 || logicalName.includes('/') ||
        typeof mimeType !== 'string' || !mimeType || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('INVALID_INPUT');
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('SHA256_MISMATCH');
    const links = this.bindings.get(id) ?? new Map<string, string>();
    const existing = [...this.assets.values()].find((asset) => asset.sha256 === sha256);
    if (existing && existing.mimeType !== mimeType) throw new Error('ASSET_BINDING_CONFLICT');
    const linkedId = links.get(logicalName);
    if ((linkedId && linkedId !== existing?.id) ||
        (existing && [...links].some(([name, assetId]) => name !== logicalName && assetId === existing.id))) {
      throw new Error('ASSET_BINDING_CONFLICT');
    }
    const asset = existing ?? { id: randomUUID(), sha256, mimeType, bytes: Buffer.from(bytes) };
    if (!existing) this.assets.set(asset.id, asset);
    links.set(logicalName, asset.id);
    this.bindings.set(id, links);
    return { assetVersionId: asset.id, logicalName, sha256: asset.sha256, byteSize: asset.bytes.byteLength, mimeType: asset.mimeType };
  }
  readAsset(id: string) { return this.assets.get(id) ?? null; }
  listAttempts(jobId: string) {
    return [...this.attempts.values()].filter((attempt) => attempt.jobId === jobId).reverse().map((attempt) => ({
      id: attempt.id, job_id: attempt.jobId, fencing_token: attempt.fencingToken, heartbeat_seq: attempt.heartbeatSeq,
      state: attempt.state, error_detail: attempt.errorDetail ?? null,
    }));
  }
  getJobResult(jobId: string) {
    const attempt = [...this.attempts.values()].filter((item) => item.jobId === jobId).at(-1);
    if (!attempt) return null;
    const manifest = this.manifests.get(attempt.id) ?? null;
    const assets = [...(this.bindings.get(attempt.id) ?? [])].map(([logicalName, assetId]) => {
      const asset = this.assets.get(assetId)!;
      const isObject = manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest);
      const legacy = !this.manifests.has(attempt.id) || (isObject && !Object.hasOwn(manifest, 'outputs'));
      const outputs = isObject && Array.isArray((manifest as any).outputs) ? (manifest as any).outputs : [];
      return { id: asset.id, logicalName, sha256: asset.sha256, mimeType: asset.mimeType, byteSize: asset.bytes.byteLength,
        selectable: attempt.state === 'succeeded' && (legacy || outputs.some((output: any) =>
          typeof output?.assetVersionId === 'string' && output.assetVersionId.toLowerCase() === asset.id.toLowerCase())) };
    });
    const selected = this.selected.get(jobId);
    return { job_id: jobId, attempt_id: attempt.id, attempt_state: attempt.state, error_detail: attempt.errorDetail ?? null, manifest: structuredClone(manifest), assets,
      selected_asset_version_id: selected?.assetVersionId ?? null, selected_by: selected?.actor ?? null };
  }
  selectJobOutput(jobId: string, assetVersionId: string, actor: string) {
    if (!actor) throw new Error('INVALID_ACTOR');
    const result = this.getJobResult(jobId);
    if (!result?.assets.some((asset) => asset.id === assetVersionId && asset.selectable)) throw new Error('ASSET_NOT_LINKED_TO_JOB');
    this.selected.set(jobId, { assetVersionId, actor });
    return { job_id: jobId, asset_version_id: assetVersionId, selected_by: actor };
  }
  cancel(id: string, token: number): Attempt { const a = this.require(id, token); if (a.state === 'succeeded') throw new Error('INVALID_STATE'); a.state = 'cancelled'; return a; }
  markUnknown(id: string, token: number, _error: unknown, _externalRunId?: string): Attempt { const a = this.require(id, token); if (!['leased','running'].includes(a.state)) throw new Error('INVALID_STATE'); a.state = 'unknown'; return a; }
  get(id: string, token: number): Attempt { return this.require(id, token); }
  private require(id: string, token: number): Attempt { const a = this.attempts.get(id); if (!a || a.fencingToken !== token) throw new Error('FENCING_REJECTED'); return a; }
}
