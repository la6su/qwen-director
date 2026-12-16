import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

/**
 * Local Weight verification for Steppe upscalers. The ComfyUI Steppe extension
 * downloads missing released models on demand; QwenDirector must never rely on
 * that. Before submit, the worker resolves every Steppe weight referenced by
 * the executed graph against the local models root and fails closed when a
 * file is missing or empty. No download path exists here.
 */

/** Directory inside the Comfy models root where Steppe weights are pinned. */
export const STEPPE_MODEL_WEIGHT_DIR = 'latent_upscale_models';

/** Fail-closed disk verification for all Steppe weights used by a graph. */
export async function assertSteppeModelWeightsOnDisk(modelsRoot: string, modelNames: string[]): Promise<void> {
  if (!modelsRoot || !isAbsolute(modelsRoot)) throw new Error('STEPPE_WEIGHTS_ROOT_INVALID');
  for (const name of modelNames) {
    if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error(`STEPPE_WEIGHT_NAME_UNSAFE:${String(name)}`);
    const file = join(modelsRoot, STEPPE_MODEL_WEIGHT_DIR, name);
    let stats;
    try { stats = await stat(file); } catch { throw new Error(`STEPPE_WEIGHT_MISSING:${name}`); }
    if (!stats.isFile() || stats.size === 0) throw new Error(`STEPPE_WEIGHT_EMPTY:${name}`);
  }
}