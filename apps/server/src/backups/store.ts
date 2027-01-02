import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, type Stats, type StatsFs } from 'node:fs';
import {
  access,
  constants,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  type BackupItem,
  type BackupKind,
  type BackupOverview,
  backupFileName,
  backupScheduleSchema,
  DEFAULT_BACKUP_SCHEDULE,
  parseBackupFileName,
} from '@throw/shared';
import { z } from 'zod';
import { isLastingDir } from '../lib/lastingDir';
import { openArchive, secretFingerprint, verifyArchive } from './archive';
import { BackupError, NoRoomError } from './errors';
import { latestKnownMigration } from './postgres';

/** Where a server's state lives and what its backups are checked against. */
export type BackupConfig = {
  databaseUrl: string;
  attachmentsDir: string;
  backupsDir: string;
  migrationsFolder: string;
  secret: string;
  appVersion: string | null;
};

const WORK = '.tmp';
const SCHEDULE = 'schedule.json';
const STALE_WORK_MS = 6 * 60 * 60 * 1000;
/** What backups leave free: the disk is often the database's too, and Postgres stops without. */
const SPACE_MARGIN = 32 * 1024 * 1024;

/**
 * A private directory for one operation's intermediate files, inside the backups directory
 * so a finished archive moves into place with a rename. The caller removes it.
 */
export async function workDir(backupsDir: string) {
  const dir = join(backupsDir, WORK, randomUUID());
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * The same for a scheduled backup. Only one is ever made at a time, so what is there is from one that
 * was cut off, maybe a minute ago, and would take the room that this one needs.
 */
export async function scheduledWorkDir(backupsDir: string) {
  const dir = join(backupsDir, WORK, 'scheduled');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Removes what an interrupted backup or restore left behind. */
export async function clearStaleWork(backupsDir: string, now = Date.now()) {
  const root = join(backupsDir, WORK);
  for (const name of await readdir(root).catch(() => [])) {
    const dir = join(root, name);
    // Its files too: a large one is written for hours without changing its directory.
    const paths = [dir, ...(await readdir(dir).catch(() => [])).map((file) => join(dir, file))];
    const infos = await Promise.all(paths.map((path) => stat(path).catch(() => null)));
    const written = Math.max(...infos.map((info) => info?.mtimeMs ?? 0));
    if (written > 0 && now - written > STALE_WORK_MS)
      await rm(dir, { recursive: true, force: true });
  }
}

export const NO_ROOM = 'There is not enough free space for this backup.';

/**
 * Refuses what would fill a disk, before it starts. What goes to the same disk counts together.
 * The message gets the `named` amounts for the disk that is short, each with what always stays free:
 * what has to be free to start again, which is more than `bytes` once part of the work is there.
 */
export async function requireRoom(
  needs: readonly { dir: string; bytes: number; named?: readonly number[] }[],
  message: (...named: number[]) => string = () => NO_ROOM,
) {
  const disks: { dev: number; blocks: number; free: number; bytes: number; named: number[] }[] = [];
  const infos = await Promise.all(needs.flatMap(({ dir }) => [stat(dir), statfs(dir)] as const));
  for (const [index, { bytes, named = [] }] of needs.entries()) {
    const { dev } = infos[2 * index] as Stats;
    const { blocks, bavail, bsize } = infos[2 * index + 1] as StatsFs;
    const free = bavail * bsize;
    // Subvolumes of one disk are different devices with the same space. It may have been written to
    // between the two answers.
    const same = disks.find(
      (disk) =>
        disk.dev === dev || (disk.blocks === blocks && Math.abs(disk.free - free) < SPACE_MARGIN),
    );
    if (same) {
      same.bytes += bytes;
      same.named = same.named.map((amount, at) => amount + named[at]!);
    } else disks.push({ dev, blocks, free, bytes, named: [...named] });
  }
  for (const { free, bytes, named } of disks)
    if (free < bytes + SPACE_MARGIN)
      throw new NoRoomError(message(...named.map((amount) => amount + SPACE_MARGIN)));
}

/** The path of a backup by name. Names that are not backup file names never reach the disk. */
export function backupPath(backupsDir: string, name: string) {
  if (!parseBackupFileName(name)) throw new BackupError('There is no such backup.');
  return join(backupsDir, name);
}

/** A name for a new backup that no file has yet. */
export async function freeBackupName(backupsDir: string, kind: BackupKind, createdAt: Date) {
  for (let copy = 0; ; copy++) {
    const name = backupFileName(kind, createdAt, copy);
    if (!existsSync(join(backupsDir, name))) return name;
  }
}

const described = new Map<string, { size: number; mtimeMs: number; item: BackupItem }>();

/**
 * What the admin sees of one backup. Its kind and time come from the file name, which is
 * what retention goes by; the rest from its manifest, read once per file.
 */
export async function describeBackup(config: BackupConfig, name: string): Promise<BackupItem> {
  const path = backupPath(config.backupsDir, name);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new BackupError('There is no such backup.');
  const cached = described.get(name);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.item;

  const named = parseBackupFileName(name)!;
  let item: BackupItem;
  try {
    const { manifest } = await openArchive(path);
    const known = await latestKnownMigration(config.migrationsFolder);
    item = {
      name,
      kind: named.kind,
      createdAt: manifest.createdAt,
      size: info.size,
      appVersion: manifest.appVersion,
      users: manifest.database.users,
      tasks: manifest.database.tasks,
      includesAttachments: manifest.attachments.included,
      attachments: manifest.attachments.count,
      missingAttachments: manifest.attachments.missing,
      secretMatches: manifest.secretFingerprint === secretFingerprint(config.secret),
      problem:
        (manifest.database.latestMigration ?? 0) > known
          ? 'Made by a newer version of Throw. Update Throw to restore it.'
          : null,
    };
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    item = {
      name,
      kind: named.kind,
      createdAt: named.createdAt.toISOString(),
      size: info.size,
      appVersion: null,
      users: 0,
      tasks: 0,
      includesAttachments: false,
      attachments: 0,
      missingAttachments: 0,
      secretMatches: true,
      problem: error.message,
    };
  }
  described.set(name, { size: info.size, mtimeMs: info.mtimeMs, item });
  return item;
}

async function backupNames(backupsDir: string) {
  const names = await readdir(backupsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter((name) => parseBackupFileName(name));
}

/** The backups in the directory, newest first. */
export async function listBackups(config: BackupConfig): Promise<BackupItem[]> {
  const names = await backupNames(config.backupsDir);
  for (const name of described.keys()) if (!names.includes(name)) described.delete(name);
  const items: BackupItem[] = [];
  for (const name of names) {
    // A file removed between the listing and the read is simply gone.
    const item = await describeBackup(config, name).catch(() => null);
    if (item) items.push(item);
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteBackup(backupsDir: string, name: string) {
  const path = backupPath(backupsDir, name);
  if (!existsSync(path)) throw new BackupError('There is no such backup.');
  await rm(path);
}

/** Without its ending, a second backup made in one second (`…-1`) sorts after the first. */
const sortName = (name: string) => name.replace(/\.zip$/, '');

/**
 * Keeps the newest `keep` backups of one kind and removes the older ones. Other kinds are
 * never touched, so a scheduled backup's retention cannot delete one made by hand.
 */
export async function pruneBackups(
  backupsDir: string,
  kind: BackupKind,
  keep: number,
  spare?: string,
) {
  const names = (await backupNames(backupsDir))
    .filter((name) => parseBackupFileName(name)?.kind === kind)
    .sort((a, b) => sortName(b).localeCompare(sortName(a), 'en', { numeric: true }));
  const removed = names.slice(Math.max(0, keep)).filter((name) => name !== spare);
  for (const name of removed) await rm(join(backupsDir, name), { force: true });
  return removed;
}

/**
 * Prunes after a new backup. One made while files were missing, as when their volume was left
 * out of the Compose file, does not replace the last that has them all: that one stays too.
 */
export async function pruneAfterBackup(config: BackupConfig, name: string, keep: number) {
  const { kind, missingAttachments } = await describeBackup(config, name);
  const whole =
    missingAttachments > 0
      ? (await listBackups(config)).find(
          (backup) =>
            backup.kind === kind && backup.includesAttachments && backup.missingAttachments === 0,
        )
      : undefined;
  return pruneBackups(config.backupsDir, kind, keep, whole?.name);
}

/** Stops a file that says nothing of its size, before it fills the disk. */
function atMost(bytes: number) {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.byteLength;
      if (seen > bytes) callback(new NoRoomError(NO_ROOM));
      else callback(null, chunk);
    },
  });
}

/**
 * Takes in an archive from elsewhere (an upload, or a file given to the CLI) once every file
 * in it matches its checksum. `length` is its size, as far as it is known.
 */
export async function importBackup(config: BackupConfig, source: Readable, length = 0) {
  const work = await workDir(config.backupsDir);
  try {
    await requireRoom([{ dir: config.backupsDir, bytes: length }]);
    const { bavail, bsize } = await statfs(config.backupsDir);
    const file = join(work, 'import.zip');
    await pipeline(
      source,
      atMost(bavail * bsize - SPACE_MARGIN),
      createWriteStream(file, { mode: 0o600 }),
    );
    const { manifest } = await verifyArchive(file);
    const name = await freeBackupName(config.backupsDir, 'upload', new Date(manifest.createdAt));
    await rename(file, join(config.backupsDir, name));
    return name;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function destinationStatus(
  config: BackupConfig,
): Promise<BackupOverview['destination']> {
  await mkdir(config.backupsDir, { recursive: true, mode: 0o700 }).catch(() => {});
  const space = await statfs(config.backupsDir).catch(() => null);
  const writable = await access(config.backupsDir, constants.W_OK).then(
    () => true,
    () => false,
  );
  return {
    freeBytes: space && writable ? space.bavail * space.bsize : null,
    // Postgres may be on another host; only the operator can verify disk separation.
    sameDiskAsData: true,
    persistent: await isLastingDir(config.backupsDir, { unknown: true }),
  };
}

const scheduleStateSchema = z.object({
  schedule: backupScheduleSchema,
  /** The local date of the last scheduled run, so each day's backup runs once. */
  lastRunDate: z.string().nullable(),
  /** False when none ran on that date, which only says not to start before the next. */
  ran: z.boolean().default(true),
  /**
   * There while the run of `lastRunDate` is under way, so a start that finds it knows that the run was
   * cut off: when it began, and the date that `lastRunDate` then goes back to.
   */
  unfinished: z.object({ since: z.iso.datetime(), lastRunDate: z.string() }).optional(),
  /** The date whose run was cut off. It is tried once more, and that try is not noted as unfinished. */
  cutOff: z.string().nullish(),
});
export type ScheduleState = z.infer<typeof scheduleStateSchema>;

/**
 * The schedule lives beside the backups rather than in the database, so restoring a backup
 * does not put back the schedule of the day it was made.
 */
export async function readSchedule(backupsDir: string): Promise<ScheduleState> {
  try {
    return scheduleStateSchema.parse(
      JSON.parse(await readFile(join(backupsDir, SCHEDULE), 'utf8')),
    );
  } catch {
    return { schedule: DEFAULT_BACKUP_SCHEDULE, lastRunDate: null, ran: false };
  }
}

export const writeSchedule = (backupsDir: string, state: ScheduleState) =>
  writeState(backupsDir, SCHEDULE, state);

export const writeState = (backupsDir: string, file: string, state: unknown) =>
  writeNote(backupsDir, file, `${JSON.stringify(state, null, 2)}\n`);

/** Writes what the server remembers beside its backups, whole or not at all. */
export async function writeNote(backupsDir: string, file: string, text: string) {
  await mkdir(backupsDir, { recursive: true, mode: 0o700 });
  const temporary = join(backupsDir, `.${file}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, join(backupsDir, file));
  } finally {
    // A full disk would leave another at every try.
    await rm(temporary, { force: true });
  }
}
