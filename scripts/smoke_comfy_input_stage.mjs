import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageComfyReferenceToInput } from '../apps/worker/src/comfy-input-stage.ts';

const root = await mkdtemp(join(tmpdir(), 'qwendirector-comfy-stage-'));
const outside = await mkdtemp(join(tmpdir(), 'qwendirector-comfy-stage-outside-'));
try {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const staged = await stageComfyReferenceToInput(root, bytes, 'qd-0-asset-actor-ref.png', 'qwendirector_refs/attempt-1');
  assert.deepEqual(staged, { name: 'qd-0-asset-actor-ref.png', subfolder: 'qwendirector_refs/attempt-1', type: 'input' });
  assert.deepEqual(new Uint8Array(await readFile(join(root, staged.subfolder, staged.name))), bytes);
  await assert.rejects(() => stageComfyReferenceToInput(root, bytes, staged.name, staged.subfolder), { code: 'EEXIST' }, 'staging must never overwrite a reference');
  await assert.rejects(() => stageComfyReferenceToInput(root, bytes, '../escape.png', staged.subfolder), /INVALID_REFERENCE_FILENAME/);
  await assert.rejects(() => stageComfyReferenceToInput(root, bytes, 'escape.png', 'qwendirector_refs/../outside'), /INVALID_REFERENCE_SUBFOLDER/);
  await assert.rejects(() => stageComfyReferenceToInput('relative/input', bytes, 'safe.png', 'attempt-1'), /COMFY_INPUT_ROOT_ABSOLUTE_REQUIRED/);

  await mkdir(join(root, 'qwendirector_refmods'));
  await symlink(outside, join(root, 'qwendirector_refmods', 'attempt-escape'));
  await assert.rejects(() => stageComfyReferenceToInput(root, bytes, 'escape.png', 'qwendirector_refmods/attempt-escape'), /COMFY_INPUT_PATH_NOT_DIRECTORY/);
  assert.deepEqual(await (await import('node:fs/promises')).readdir(outside), []);
  console.log('OK: shared Comfy staging is attempt-scoped, no-overwrite, and path-contained');
} finally {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}
