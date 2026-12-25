import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';

/** The mount a path is on, from `/proc/self/mountinfo`: the deepest one that contains it. */
export function mountOf(path: string, mountinfo: string) {
  let found: { point: string; type: string } | null = null;
  for (const line of mountinfo.split('\n')) {
    const [mount, source] = line.split(' - ');
    const point = mount?.split(' ')[4];
    const type = source?.split(' ')[0];
    if (!point || !type) continue;
    const contains = point === '/' || path === point || path.startsWith(`${point}/`);
    // Later lines are mounted over earlier ones at the same place.
    if (contains && point.length >= (found?.point.length ?? 0)) found = { point, type };
  }
  return found;
}

/**
 * Whether files in a directory outlive the container: outside one always, inside one only on
 * a mounted volume. The container's own layer goes the next time its image is updated.
 * `unknown` is the answer when the mounts cannot be read.
 */
export async function isLastingDir(dir: string, { unknown }: { unknown: boolean }) {
  try {
    const mountinfo = await readFile('/proc/self/mountinfo', 'utf8').catch(() => null);
    const contained =
      existsSync('/.dockerenv') ||
      existsSync('/run/.containerenv') ||
      // Other runtimes leave no file, but a container's root is a layered file system.
      (mountinfo !== null && mountOf('/', mountinfo)?.type === 'overlay');
    if (!contained) return true;
    if (mountinfo === null) return unknown;
    const mount = mountOf(await realpath(dir), mountinfo);
    return mount !== null && mount.point !== '/' && mount.type !== 'tmpfs';
  } catch {
    return unknown;
  }
}
