import { existsSync } from 'node:fs';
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
import { directoryBesideDatabase } from './databaseDisk';
import { BackupError, RolledBackError } from './errors';
import {
  databaseInfo,
  dropLeftScratch,
  dumpDatabase,
  hasThrowData,
  latestKnownMigration,
  listedAttachments,
  restoreDatabase,
  rowsAsText,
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
 * what is left once the scratch database is loaded. The dump and the safety backup come on top.
 * `files` is the part beside the backups, the rows as text, and `database` the part of Postgres, for
 * when that is on a disk of its own.
 *
 * The data is there in the scratch database, as text, and in the tables, whose old rows stay until
 * the end. Postgres logs all of it, keeps the log until Electric has read it, and sets the rows
 * aside for Electric too. Comments and activity are written twice (`resetFeedFile`), so a database
 * of little else takes the most: 9.2 and 7.4 times, as measured (docs/backups.md).
 *
 * `loaded` is asked for all along while the backup loads, for what is there by then. That stops one
 * that turns out larger than was known while there is still room to spare.
 *
 * Text that repeats itself, as logs do, takes far less in the database than written out, which
 * happens once. So that is counted, and `besideText` is what Postgres takes for such data on top.
 */
const ROOM = {
  start: { all: 10, files: 4, database: 9, besideText: 5 },
  loaded: { all: 8, files: 4, database: 7.5, besideText: 3 },
};

/**
 * The most that rows of this much text take in the database: 10 MB when it is empty, and small rows
 * with many indexes 1.8 times their text, as measured. An earlier release's backup does not say how
 * large its data is, and this is all that is known of it before it is loaded.
 */
const mostLoaded = (text: number) => 12 * 1024 * 1024 + 2 * text;

const totalSize = (files: readonly StoredFile[]) => files.reduce((sum, file) => sum + file.size, 0);

type Need = { dir: string; bytes: number };

/**
 * Refuses a restore that would fill a disk. A Postgres without room stops for everyone. `whole` is
 * what a restore needs from its start: the least and the most of it when only those are known, and
 * the least alone when it is `atLeast`.
 */
const requireRestoreRoom = (rest: Need[], whole: Need[][], atLeast = false) =>
  requireRoom(
    rest.map((need, index) => ({ ...need, named: whole.map((needs) => needs[index]!.bytes) })),
    (...named) => {
      const [least, most] = named.map((bytes) => Math.ceil(bytes / 1024 / 1024));
      const about = atLeast ? 'more than' : 'about';
      const amount = most === undefined ? `${about} ${least}` : `between ${least} and ${most}`;
      return `Restoring needs ${amount} MB of free space for a while, and the server has less.`;
    },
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

  let safetyBackup: string | null = null;
  let missingAttachments = 0;
  const work = await workDir(config.backupsDir);
  try {
    const { backupsDir, attachmentsDir } = config;
    // The disk with the backups is often the database's too, and is taken for it if nothing says
    // otherwise. A Postgres on a disk that this server does not see has to have the room itself.
    const beside = await directoryBesideDatabase(config.databaseUrl, [
      backupsDir,
      ...(existsSync(attachmentsDir) ? [attachmentsDir] : []),
    ]);
    const { size } = manifest.database;
    let text = 0;
    const needs = (stage: keyof typeof ROOM, data: number, dump = 0): Need[] => {
      const times = ROOM[stage];
      const written =
        beside === backupsDir
          ? Math.max(times.all * data, text + times.besideText * data)
          : Math.max(times.files * data, text);
      return [
        // The safety backup is counted as large as the data it is of.
        { dir: backupsDir, bytes: dump + written + liveSize },
        ...(beside && beside !== backupsDir ? [{ dir: beside, bytes: times.database * data }] : []),
        ...(files.length > 0 ? [{ dir: attachmentsDir, bytes: totalSize(files) }] : []),
      ];
    };
    /** All that the restore needs, for the message, once this much is known to be data. */
    const whole = (data: number) =>
      size === undefined
        ? [
            needs('start', data, dumpSize),
            needs('start', Math.max(data, mostLoaded(text)), dumpSize),
          ]
        : [needs('start', Math.max(data, size), dumpSize)];
    const dumpFile = join(work, DATABASE);
    // Unpacked first, so that a refusal can name all that the rows take.
    const asked = needs('start', size ?? 0, dumpSize);
    const toUnpack = asked.map((need, index) => ({ ...need, bytes: index === 0 ? dumpSize : 0 }));
    await requireRestoreRoom(toUnpack, [asked], true);
    await extractFile(archive, DATABASE, dumpFile);
    // The dump is compressed, and can hold a hundred times its own size.
    text = await rowsAsText(config.databaseUrl, dumpFile);
    await requireRestoreRoom(needs('start', size ?? 0), whole(0));
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir: work,
      migrationsFolder: config.migrationsFolder,
      migrated,
      // The scratch database is there already, and is not part of the rest.
      whileLoading: (loaded) => requireRestoreRoom(needs('loaded', loaded), whole(loaded)),
      // Now that its size is known for certain.
      onLoaded: (loaded) =>
        requireRestoreRoom(needs('loaded', loaded), [needs('start', loaded, dumpSize)]),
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
    else if (safetyBackup) console.warn(`The database as it was before is in ${safetyBackup}.`);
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
