import { describe, expect, it } from 'vitest';
import { parseMounts, sharedDirectory } from './databaseDisk';

const line = (device: string, path: string, source: string) =>
  `1317 1303 ${device} /some/_data ${path} rw,relatime master:1 - ext4 ${source} rw,seclabel`;
const BACKUPS = '/data/backups';
const ATTACHMENTS = '/data/attachments';
const DATA = '/var/lib/postgresql/data';
const MAIN = ['8:1', '/dev/sda1'] as const;
const OTHER = ['8:17', '/dev/sdb1'] as const;
type Disk = readonly [device: string, source: string];

/** A container: its own layer, what Docker puts in /etc, and volumes. */
const container = (volumes: Record<string, Disk>, docker: Disk = MAIN) =>
  parseMounts(
    [
      line('0:55', '/', 'overlay'),
      line(docker[0], '/etc/hosts', docker[1]),
      ...Object.entries(volumes).map(([path, disk]) => line(disk[0], path, disk[1])),
    ].join('\n'),
  );
const app = (backups: Disk, attachments: Disk) => ({
  bootId: 'here',
  mounts: container({ [BACKUPS]: backups, [ATTACHMENTS]: attachments }),
});
const database = (volumes: Record<string, Disk>, bootId = 'here') => ({
  bootId,
  mounts: container(volumes),
  dataDirectory: DATA,
});
const shared = (
  here: ReturnType<typeof app>,
  there: Parameters<typeof sharedDirectory>[1],
): string | null => sharedDirectory(here, there, [BACKUPS, ATTACHMENTS]);

describe('which directory shares a disk with Postgres', () => {
  it('is the one with the backups in the supplied setup', () => {
    expect(shared(app(MAIN, MAIN), database({ [DATA]: MAIN }))).toBe(BACKUPS);
    // One disk can have several device numbers, and is still the same source.
    expect(shared(app(MAIN, MAIN), database({ [DATA]: ['0:38', '/dev/sda1'] }))).toBe(BACKUPS);
  });

  it('is the one with the attachments when the backups have a disk of their own', () => {
    expect(shared(app(OTHER, MAIN), database({ [DATA]: MAIN }))).toBe(ATTACHMENTS);
  });

  it('is none when Postgres has a disk of its own, or runs on another machine', () => {
    expect(shared(app(MAIN, MAIN), database({ [DATA]: OTHER }))).toBeNull();
    // Whose disks may well have the same names.
    expect(shared(app(MAIN, MAIN), database({ [DATA]: MAIN }, 'there'))).toBeNull();
  });

  it('is taken to be the first when Postgres may write to it elsewhere', () => {
    const log = { [DATA]: OTHER, '/wal': MAIN };
    expect(shared(app(MAIN, MAIN), database(log))).toBe(BACKUPS);
  });

  it('is taken to be the first whenever that cannot be told', () => {
    expect(shared(app(MAIN, MAIN), null)).toBe(BACKUPS);
    // The data is in the container's own layer, which is on Docker's disk.
    expect(shared(app(MAIN, MAIN), database({}))).toBe(BACKUPS);
    expect(shared(app(MAIN, MAIN), database({ [DATA]: OTHER }, ''))).toBe(BACKUPS);
    // A network share may be of the very disk that Postgres is on, on whichever machine.
    const share = ['0:60', 'nas:/backups'] as const;
    expect(shared(app(share, MAIN), database({ [DATA]: MAIN }, 'there'))).toBe(BACKUPS);
    expect(shared(app(MAIN, MAIN), database({ [DATA]: share }, 'there'))).toBe(BACKUPS);
  });
});

it('reads mounts with odd names, and takes the innermost', () => {
  const mounts = parseMounts(
    [line('8:1', '/', '/dev/sda1'), line('8:17', '/mnt/my\\040disk', '/dev/sdb1'), ''].join('\n'),
  );
  expect(mounts).toHaveLength(2);
  const place = { bootId: 'here', mounts };
  const at = (dataDirectory: string) =>
    sharedDirectory(place, { ...place, dataDirectory }, ['/mnt/my disk/backups', '/srv']);
  expect(at('/mnt/my disk/pg')).toBe('/mnt/my disk/backups');
  expect(at('/mnt/my disks/pg')).toBe('/srv');
});
