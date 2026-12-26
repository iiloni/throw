import { readFile, realpath } from 'node:fs/promises';
import { serverPlace } from './postgres';

/** The machine a process runs on, by the id its kernel took when it started, and its disks. */
export type Place = { bootId: string; mounts: Mount[] };
type Mount = { device: string; path: string; source: string };

export function parseMounts(mountinfo: string): Mount[] {
  return mountinfo.split('\n').flatMap((line) => {
    const [mount, filesystem] = line.split(' - ');
    const [, , device, , path] = mount?.split(' ') ?? [];
    const source = filesystem?.split(' ')[1];
    if (!device || !path || !source) return [];
    // Spaces and the like are written as octal codes.
    const plain = path.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
    return [{ device, path: plain, source }];
  });
}

const holds = (mount: Mount, path: string) =>
  path === mount.path || path.startsWith(mount.path === '/' ? '/' : `${mount.path}/`);

/** The mount that a path is on: the innermost, and of those the one that covers the others. */
const mountOf = (mounts: readonly Mount[], path: string) =>
  mounts.reduce<Mount | null>(
    (found, mount) =>
      holds(mount, path) && mount.path.length >= (found?.path.length ?? 0) ? mount : found,
    null,
  );

const isDisk = (mount: Mount | null): mount is Mount => mount?.source.startsWith('/dev/') ?? false;

/**
 * Which of this server's directories shares a disk with Postgres, or null when none does. It is
 * the first one whenever that cannot be told: a network share or a container's own layer may be on
 * any disk, and a Postgres that turns out to be on a full one stops for everyone.
 */
export function sharedDirectory(
  here: Place,
  there: (Place & { dataDirectory: string }) | null,
  directories: readonly [string, ...string[]],
): string | null {
  const [first] = directories;
  if (!there?.bootId || !here.bootId) return first;
  const data = mountOf(there.mounts, there.dataDirectory);
  const own = directories.map((directory) => mountOf(here.mounts, directory));
  if (!isDisk(data) || !own.every(isDisk)) return first;
  if (there.bootId !== here.bootId) return null;
  const directoryOn = (disk: Mount) =>
    directories.find((_, index) => {
      const mount = own[index];
      return mount?.device === disk.device || mount?.source === disk.source;
    });
  const beside = directoryOn(data);
  if (beside) return beside;
  // Its log or a tablespace may be a link to anywhere else that it can see. What Docker puts in
  // /etc is on Docker's own disk, whatever the container keeps its data on.
  for (const mount of there.mounts) {
    const found = /^\/etc\//.test(mount.path) ? undefined : directoryOn(mount);
    if (found) return found;
  }
  return null;
}

/** `sharedDirectory` for the Postgres at a URL. The directories must exist. */
export async function directoryBesideDatabase(
  url: string,
  directories: readonly [string, ...string[]],
) {
  try {
    const [bootId, mountinfo, there, ...paths] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readFile('/proc/self/mountinfo', 'utf8'),
      serverPlace(url),
      ...directories.map((directory) => realpath(directory)),
    ]);
    const shared = sharedDirectory(
      { bootId: bootId.trim(), mounts: parseMounts(mountinfo) },
      there && {
        bootId: there.bootId.trim(),
        mounts: parseMounts(there.mountinfo),
        dataDirectory: there.dataDirectory,
      },
      paths as [string, ...string[]],
    );
    return shared === null ? null : directories[paths.indexOf(shared)]!;
  } catch {
    return directories[0];
  }
}
