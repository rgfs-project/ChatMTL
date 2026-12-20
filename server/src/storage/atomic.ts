import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { StoragePaths } from './paths';

export interface AtomicWriteOptions {
  /** Test/fault-injection hook run after the temp file is fsynced, before rename. */
  beforeRename?: () => void | Promise<void>;
  idFactory?: () => string;
}

function unsupportedDirectoryFsync(error: unknown): boolean {
  if (process.platform === 'win32') return true;
  const code = (error as { code?: unknown })?.code;
  return code === 'EINVAL' || code === 'ENOTSUP' || code === 'EBADF' || code === 'EISDIR';
}

/** fsync a parent where the platform exposes directory fsync. */
export async function fsyncDirectory(directory: string): Promise<void> {
  // Windows does not expose a usable directory fsync in Node.  This is the
  // documented durability caveat; file fsync and rename are still performed.
  if (process.platform === 'win32') return;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (!unsupportedDirectoryFsync(error)) throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Write .<name>.<uuid>.tmp in the target directory, fsync it, rename over the
 * target, then fsync the parent.  A failure before rename leaves the old target
 * untouched; the temp is intentionally left for the startup non-evidence sweep.
 */
export async function atomicWriteFile(
  paths: StoragePaths,
  target: string,
  contents: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const safeTarget = paths.assertInside(target);
  const id = (options.idFactory ?? randomUUID)();
  const temporary = paths.tempPathFor(safeTarget, id);
  const bytes = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : contents;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await options.beforeRename?.();
    await rename(temporary, safeTarget);
    const parent = paths.assertInside(path.dirname(safeTarget));
    await fsyncDirectory(parent);
  } finally {
    await handle?.close();
  }
}

/** Rename a canonical file to its deletion mark without replacing a mark. */
export async function atomicRenameNoReplace(
  paths: StoragePaths,
  source: string,
  target: string,
): Promise<void> {
  const safeSource = paths.assertInside(source);
  const safeTarget = paths.assertInside(target);
  try {
    await lstat(safeTarget);
    const error = new Error('Deletion mark already exists') as Error & { code?: string };
    error.code = 'EEXIST';
    throw error;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'ENOENT') throw error;
  }
  await rename(safeSource, safeTarget);
  const parent = paths.assertInside(path.dirname(safeTarget));
  await fsyncDirectory(parent);
}

/** Remove one validated file and durable-parent sync; ENOENT is optional. */
export async function removeFile(
  paths: StoragePaths,
  target: string,
  missingOk = true,
): Promise<void> {
  const safeTarget = paths.assertInside(target);
  try {
    await unlink(safeTarget);
    const parent = paths.assertInside(path.dirname(safeTarget));
    await fsyncDirectory(parent);
  } catch (error) {
    if (missingOk && (error as { code?: unknown })?.code === 'ENOENT') return;
    throw error;
  }
}
