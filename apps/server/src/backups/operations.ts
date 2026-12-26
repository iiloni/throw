import { access, constants, mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupKind } from '@throw/shared';
import { bringBack, listOriginals, type StoredFile, storageProblem } from '../attachments/storage';
import {
  absentAttachments,
  DATABASE,
  extractAttachments,
  extractFile,
  type Manifest,
  verifyArchive,
  writeArchive,
} from './archive';
import { BackupError, RolledBackError } from './errors';
import {
  databaseInfo,
  dropLeftScratch,
  dumpDatabase,
  hasThrowData,
  latestKnownMigration,
  listedAttachments,
  restoreDatabase,
} from './postgres';
import {
  type BackupConfig,
  clearStaleWork,
  deleteBackup,
  freeBackupName,
  pruneBackups,
  requireRoom,
  workDir,
} from './store';

// The database of a moment ago is kept before each restore; these are for undoing one.
const SAFETY_BACKUPS_KEPT = 3;

/**
 * The free space that a restore takes, as multiples of the size of its data: for all of it, and for
 * what is left once the scratch database is loaded. The dump and the safety backup come on top. The
 * data is there in the scratch database, as text, and in the tables, whose old rows stay until the
 * end. Postgres logs all of it, keeps the log until Electric has read it, and sets the rows aside
 * for Electric too. Comments and activity are written twice (`resetFeedFile`), so a database of
 * little else takes the most: 9.2 and 7.4 times, as measured (docs/backups.md).
 */
const ROOM = { start: 10, loaded: 8 };

const totalSize = (files: readonly StoredFile[]) => files.reduce((sum, file) => sum + file.size, 0);

/**
 * Refuses a restore that would fill a disk. The disk with the backups is often the database's too,
 * and a Postgres without room stops for everyone.
 */
const requireRestoreRoom = (config: BackupConfig, bytes: number, files: readonly StoredFile[]) =>
  requireRoom(
    [
      { dir: config.backupsDir, bytes },
      ...(files.length > 0 ? [{ dir: config.attachmentsDir, bytes: totalSize(files) }] : []),
    ],
    (needed) =>
      `Restoring needs about ${Math.ceil(needed / 1024 / 1024)} MB of free space for a while, and the server has less.`,
  );

type CreateOptions = {
  kind: Exclude<BackupKind, 'upload'>;
  /** Without them the backup holds the database alone. */
  includeAttachments: boolean;
};

/**
 * Backs up the server while it runs. pg_dump reads one consistent database snapshot. The files
 * are listed after it, with those removed since it began, so every file it names is among them.
 */
export async function createBackup(config: BackupConfig, options: CreateOptions) {
  // Said plainly up front: a bind mount owned by another user is the usual way this fails.
  await mkdir(config.backupsDir, { recursive: true, mode: 0o700 }).catch(() => {});
  await access(config.backupsDir, constants.W_OK).catch(() => {
    throw new BackupError(
      `The server cannot write to its backups directory, ${config.backupsDir}. ` +
        'Make it writable by the user the server runs as (UID 1000 in the Docker image).',
    );
  });
  await clearStaleWork(config.backupsDir);
  const work = await workDir(config.backupsDir);
  try {
    const database = await databaseInfo(config.databaseUrl);
    const { attachmentsDir } = config;
    const room = (bytes: number) => requireRoom([{ dir: config.backupsDir, bytes }]);
    await room(options.includeAttachments ? totalSize(await listOriginals(attachmentsDir)) : 0);

    const dumpFile = join(work, DATABASE);
    const startedAt = Date.now();
    // Asked first: a file named here is still listed below, even if it is removed meanwhile.
    const expected = options.includeAttachments ? await listedAttachments(config.databaseUrl) : [];
    await dumpDatabase(config.databaseUrl, dumpFile);
    const files = options.includeAttachments ? await listOriginals(attachmentsDir, startedAt) : [];
    const here = new Set(files.map(({ id }) => id));
    // The archive has the dump again, beside the files.
    await room((await stat(dumpFile)).size + totalSize(files));
    const missing = expected.filter((id) => !here.has(id)).length;
    if (missing > 0)
      console.warn(
        `The files of ${missing} attachments are not in ${attachmentsDir}, so this backup is without them.`,
      );
    const attachments = options.includeAttachments ? { dir: attachmentsDir, files, missing } : null;
    const createdAt = new Date();
    const archive = join(work, 'archive.zip');
    await writeArchive(archive, {
      kind: options.kind,
      createdAt,
      appVersion: config.appVersion,
      secret: config.secret,
      database,
      dumpFile,
      attachments,
    });
    const name = await freeBackupName(config.backupsDir, options.kind, createdAt);
    await rename(archive, join(config.backupsDir, name));
    return name;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type RestoreOutcome = {
  manifest: Manifest;
  /** The database as it was just before, or null on a server that had none. */
  safetyBackup: string | null;
  /** Attachments in the restored data whose files are not on this server. */
  missingAttachments: number;
};

/**
 * Puts the server back to a verified backup, or fails and leaves its data as it was. Attachments'
 * files go first and only add to the directory: whenever this is stopped, the rows that are there
 * have theirs, and the hourly sweep sets aside any that none has. Nothing may write to the database
 * meanwhile: the server refuses requests during a restore, and the CLI runs with it stopped.
 */
export async function restoreBackup(
  config: BackupConfig,
  path: string,
  { withAttachments = true } = {},
): Promise<RestoreOutcome> {
  const archive = await verifyArchive(path);
  const { manifest } = archive;
  const known = await latestKnownMigration(config.migrationsFolder);
  if ((manifest.database.latestMigration ?? 0) > known) {
    throw new BackupError(
      'This backup was made by a newer version of Throw. Update Throw, then restore it.',
    );
  }

  const files = withAttachments ? await absentAttachments(archive, config.attachmentsDir) : [];
  if (files.length > 0) {
    const problem = await storageProblem(config.attachmentsDir);
    if (problem) throw new BackupError(`This backup has attachments. ${problem}`);
  }

  const hasData = await hasThrowData(config.databaseUrl);
  let migrated = false;
  let liveSize = 0;
  if (hasData) {
    // A restore fills the tables that are there. Under a database a newer Throw has
    // migrated, that would leave this version's rows in that version's schema, with its
    // data migrations never applied to them.
    const { latestMigration, size } = await databaseInfo(config.databaseUrl);
    liveSize = size;
    migrated = latestMigration === known;
    if ((latestMigration ?? 0) > known) {
      throw new BackupError(
        'This server’s database was migrated by a newer version of Throw than the one ' +
          'running. Restore with that version, or start this one on an empty database first ' +
          '(see “Going back after a bad update” in docs/backups.md).',
      );
    }
  }

  // Whole copies of the database, which would take the room this one needs.
  await dropLeftScratch(config.databaseUrl).catch((error: unknown) =>
    console.error('Could not remove what an interrupted restore left', error),
  );

  const dumpSize = manifest.files[DATABASE]!.size;
  // An earlier release's backup does not say how large it gets. This server's own data is a guide.
  const size = manifest.database.size ?? Math.max(liveSize, 3 * dumpSize);

  let safetyBackup: string | null = null;
  let missingAttachments = 0;
  const work = await workDir(config.backupsDir);
  try {
    await requireRestoreRoom(config, dumpSize + ROOM.start * size + liveSize, files);
    const dumpFile = join(work, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder: config.migrationsFolder,
      migrated,
      // Now that its size is known for certain. The scratch database is there already.
      onLoaded: (loaded) => requireRestoreRoom(config, ROOM.loaded * loaded + liveSize, files),
      // Only once the backup has proved good: one that fails must not push out the copies from
      // before the restores that worked.
      beforeReplace: async (attachments) => {
        await extractAttachments(archive, files, config.attachmentsDir);
        // Files the replaced data had removed, and this data has again, may still be set aside.
        // Left there until the rows are in, they would be deleted in the end if nobody came back.
        for (const id of attachments)
          if (!(await bringBack(id, config.attachmentsDir).catch(() => false)))
            missingAttachments += 1;
        if (hasData)
          safetyBackup = await createBackup(config, {
            kind: 'pre-restore',
            includeAttachments: false,
          });
      },
    });
  } catch (error) {
    // That copy is of what is still there, and would count against those from earlier restores.
    // Where the tables were migrated on the way, it is the only one from before that.
    if (safetyBackup && migrated && error instanceof RolledBackError)
      await deleteBackup(config.backupsDir, safetyBackup).catch(() => {});
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  // The data is in. An old copy that cannot be removed does not make that a failure.
  await pruneBackups(config.backupsDir, 'pre-restore', SAFETY_BACKUPS_KEPT).catch(
    (error: unknown) => console.error('Could not remove older backups', error),
  );
  return { manifest, safetyBackup, missingAttachments };
}
