import { chmod, mkdir } from 'node:fs/promises';

/** POSIX permissions are explicit; Windows accepts these as best-effort modes. */
export async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}
