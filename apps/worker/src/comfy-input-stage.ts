import { open, lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateTarget(filename: string, subfolder: string): string[] {
  if (!filename || filename === '.' || filename === '..' || /[\\/\0]/.test(filename)) {
    throw new Error('INVALID_REFERENCE_FILENAME');
  }
  if (!subfolder) return [];
  const parts = subfolder.split(/[\\/]/);
  if (subfolder.startsWith('/') || parts.some((part) => !part || part === '.' || part === '..' || !/^[a-zA-Z0-9_-]+$/.test(part))) {
    throw new Error('INVALID_REFERENCE_SUBFOLDER');
  }
  return parts;
}

async function ensureOwnedDirectory(root: string, parts: string[]): Promise<string> {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('COMFY_INPUT_PATH_NOT_DIRECTORY');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Several references for one attempt are staged concurrently and may
      // create the same parent folder at once. Accept that race, then verify
      // the winner below instead of failing the whole attempt on EEXIST.
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError;
      }
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('COMFY_INPUT_PATH_NOT_DIRECTORY');
    }
    const resolved = await realpath(current);
    if (!isWithin(root, resolved)) throw new Error('COMFY_INPUT_PATH_OUTSIDE_ROOT');
    current = resolved;
  }
  return current;
}

/** Stage bytes in an explicitly shared ComfyUI input root for the current QD attempt. */
export async function stageComfyReferenceToInput(
  configuredInputRoot: string,
  content: Uint8Array,
  filename: string,
  subfolder: string,
): Promise<{ name: string; subfolder: string; type: string }> {
  if (!configuredInputRoot?.trim() || !isAbsolute(configuredInputRoot)) throw new Error('COMFY_INPUT_ROOT_ABSOLUTE_REQUIRED');
  const parts = validateTarget(filename, subfolder);
  const root = await realpath(resolve(configuredInputRoot));
  const targetDirectory = await ensureOwnedDirectory(root, parts);
  const resolvedDirectory = await realpath(targetDirectory);
  if (!isWithin(root, resolvedDirectory)) throw new Error('COMFY_INPUT_PATH_OUTSIDE_ROOT');

  const targetPath = join(resolvedDirectory, filename);
  if (dirname(targetPath) !== resolvedDirectory) throw new Error('INVALID_REFERENCE_FILENAME');
  const file = await open(targetPath, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(targetPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await file.close();
  return { name: filename, subfolder: parts.join('/'), type: 'input' };
}
