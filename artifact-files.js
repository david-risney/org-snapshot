import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export class InvalidJsonError extends SyntaxError {}

export function outputDirectory(directory, group, baseDir) {
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error(`${group}.directory must be a nonempty path.`);
  }
  if (isAbsolute(directory)) return resolve(directory);
  if (!baseDir) throw new Error(`${group}.directory must be absolute in a snapshot.`);
  return resolve(baseDir, directory);
}

export async function readJson(path) {
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new InvalidJsonError(`Invalid JSON in ${path}.`, { cause: error });
  }
}

export const fileStamp = (time) => time.replace(/[:.]/g, '-');

export async function publish(directory, name, data) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const temp = join(directory, `.org-snapshot-${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
    // Link a completed file into place atomically without replacing an existing artifact.
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
  return path;
}
