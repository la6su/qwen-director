import { createHash, randomUUID } from 'node:crypto';

export type ComfyInventoryProbeResult = { ok: false } | {
  ok: true; classes: string[]; probeId: string; checkedAt: string; backendId: string;
};

// Bounded direct probe of the same ComfyUI URL used by the executor. No Director
// bearer token is sent to the backend: only a plain GET /object_info with a timeout.
export async function probeComfyInventory(comfyUrl: string, timeoutMs = 5_000): Promise<ComfyInventoryProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${comfyUrl.replace(/\/+$/, '')}/object_info`, { signal: controller.signal });
    if (!response.ok) return { ok: false };
    const payload = await response.json() as unknown;
    // Validate successful JSON object class metadata: a plain object, no arrays/null,
    // and every entry must be non-empty. Collect sorted class names.
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { ok: false };
    const entries = Object.entries(payload as Record<string, unknown>);
    if (entries.length === 0) return { ok: false };
    const classes: string[] = [];
    for (const [name, metadata] of entries) {
      if (!name || name.trim() === '') return { ok: false };
      if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return { ok: false };
      classes.push(name);
    }
    classes.sort();
    const backendId = createHash('sha256').update(comfyUrl).digest('hex');
    return { ok: true, classes, probeId: randomUUID(), checkedAt: new Date().toISOString(), backendId };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// H3 family hint derived from the actual probed classes. Scheduling itself uses
// versioned class requirements, so this stays a coarse capability signal only.
export function h3FamilyHintFromClasses(classes: string[]): boolean {
  return classes.includes('MiniMaxH3ReferenceToVideo') || classes.includes('MiniMaxH3ImageToVideo');
}
