import { SOLAR_BLOCKING_CANVAS } from '@qwendirector/workflow-adapters/workbench-catalog';

/**
 * Solar-blocking reference and parameter validation on the job-creation side.
 *
 * The workbench consumes exactly two immutable references: one Blender structure
 * video and one first-frame image, in any order. Substitution (two videos, an
 * image instead of the video, extra references) is rejected here before the plan
 * is built. Error codes reuse the reference codes the director route already
 * maps to HTTP 400; the graph-level SOLAR_BLOCKING_* codes are raised by the
 * workbench catalog validation and the worker.
 */

export type SolarBlockingReference = {
  assetVersionId: string;
  filename: string;
  type?: 'image' | 'audio' | 'video';
  role?: string;
};

/** Exactly one structure video (role 'video') and one first-frame image (role 'first-frame'). */
export function validateSolarBlockingReferences(references: SolarBlockingReference[] | undefined): void {
  if (!Array.isArray(references) || references.length !== 2) throw new Error('WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  const videos = references.filter((reference) => reference.type === 'video');
  const images = references.filter((reference) => reference.type === 'image');
  if (references.length !== videos.length + images.length) throw new Error('WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  if (videos.length !== 1) throw new Error('WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  if (images.length !== 1) throw new Error('WORKBENCH_IMAGE_REFERENCES_REQUIRED');
  if (videos[0].role !== 'video') throw new Error('INVALID_REFERENCE_ROLE');
  if (images[0].role !== 'first-frame') throw new Error('WORKBENCH_IMAGE_BINDINGS_SOLAR_FIRST_FRAME_REQUIRED');
}

/** The graph pins the canvas and cadence; job parameters may omit them but never contradict them. */
export function validateSolarBlockingParameters(params: { width?: number; height?: number; length?: number }): void {
  if (params.width !== undefined && params.width !== SOLAR_BLOCKING_CANVAS.width) throw new Error('INVALID_WORKFLOW_PLAN');
  if (params.height !== undefined && params.height !== SOLAR_BLOCKING_CANVAS.height) throw new Error('INVALID_WORKFLOW_PLAN');
  if (params.length !== undefined && params.length !== SOLAR_BLOCKING_CANVAS.length) throw new Error('INVALID_WORKFLOW_PLAN');
}