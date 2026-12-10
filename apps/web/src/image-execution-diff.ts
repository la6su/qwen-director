import type { ImageExecution } from '@qwendirector/workflow-adapters/image-execution';

export type SnapshotDiff = { seed: boolean; canvas: boolean; promptSource: boolean; samplerId: boolean };

function valid(s: ImageExecution | null | undefined): ImageExecution | null {
  return s && s.version === 1 ? s : null;
}
function canvasKey(s: ImageExecution | null): string {
  return s ? `${s.canvas.source}:${s.canvas.width ?? '?'}x${s.canvas.height ?? '?'}:${s.canvas.nodeId ?? ''}` : '';
}

/** Pure comparison of two effective-parameter snapshots; highlights differing fields. Read-only. */
export function diffSnapshots(a: ImageExecution | null | undefined, b: ImageExecution | null | undefined): SnapshotDiff {
  const av = valid(a);
  const bv = valid(b);
  return {
    seed: (av?.seed ?? null) !== (bv?.seed ?? null) || (av?.seedSource ?? '') !== (bv?.seedSource ?? ''),
    canvas: canvasKey(av) !== canvasKey(bv),
    promptSource: (av?.promptSource ?? '') !== (bv?.promptSource ?? ''),
    samplerId: (av?.samplerId ?? '') !== (bv?.samplerId ?? ''),
  };
}
