import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBackupFileName } from '@throw/shared';
import { z } from 'zod';
import { createBackup } from './operations';
import { databaseInfo, hasThrowData, latestKnownMigration } from './postgres';
import {
  type BackupConfig,
  destinationStatus,
  listBackups,
  pruneBackups,
  writeNote,
  writeState,
} from './store';

/**
 * The release that last started. In a file of its own, as releases before `update.json` keep it,
 * so that going back to one of those and forward again counts as the updates they are.
 */
const LAST_VERSION = '.last-version';
/** What an image without a release notes there, so that a release after it is seen to have run. */
const UNRELEASED = 'unreleased';
const STATE = 'update.json';
// `scripts/update.sh` backs up just before it replaces the server, which should not add a second
// backup of the same data.
const FRESH_MS = 15 * 60 * 1000;
/** A server that cannot start is restarted over and over. It gets one backup a day. */
const RETRY_MS = 24 * 60 * 60 * 1000;

const stateSchema = z.object({
  /** What the last start noted in `.last-version`, or tried to. */
  version: z.string().nullable(),
  /** The backup made before the update under way, and what that update is. */
  made: z.object({ name: z.string(), update: z.string() }).nullable(),
  /** When the last update was done. A backup from before then was of the data before it. */
  finishedAt: z.iso.datetime().nullable(),
});
type UpdateState = z.infer<typeof stateSchema>;

async function readState({ backupsDir }: BackupConfig): Promise<UpdateState> {
  try {
    return stateSchema.parse(JSON.parse(await readFile(join(backupsDir, STATE), 'utf8')));
  } catch {
    return { version: null, made: null, finishedAt: null };
  }
}

/** Null when none was noted. Empty is one that an earlier release had no room to write down. */
const lastVersion = ({ backupsDir }: BackupConfig) =>
  readFile(join(backupsDir, LAST_VERSION), 'utf8').then(
    (version) => version.trim(),
    () => null,
  );

// Without it the next start makes a backup too many, which is no reason not to start.
const writeUpdateState = (config: BackupConfig, state: UpdateState) =>
  writeState(config.backupsDir, STATE, state).catch((error: unknown) =>
    console.warn('Could not note the update beside the backups', error),
  );

/** The backup this data has already, so that one update makes one. */
async function backupOf(
  config: BackupConfig,
  update: string,
  state: UpdateState,
  previous: string | null,
  now: number,
) {
  const age = (name: string) => now - (parseBackupFileName(name)?.createdAt.getTime() ?? 0);
  const { made, finishedAt } = state;
  // Releases that note no finished update, as the last one here, could have run since without a trace.
  const window = finishedAt && state.version === previous ? RETRY_MS : FRESH_MS;
  if (
    made?.update === update &&
    age(made.name) < window &&
    existsSync(join(config.backupsDir, made.name))
  )
    return made.name;
  const recent = (await listBackups(config)).find(
    ({ kind, problem }) => kind === 'update' && problem === null,
  );
  // One from before the last update was made for that, and this data has changed since.
  if (!recent || (finishedAt && recent.createdAt <= finishedAt)) return null;
  return age(recent.name) < FRESH_MS ? recent.name : null;
}

/**
 * Backs up the database (not the attachments, which an update leaves alone) before a new
 * version first touches it: when migrations are waiting,
 * or when this release is not the one that ran last. It runs at startup, ahead of the
 * migrations, so it covers every way of updating (`docker compose pull`, an auto-updater,
 * `scripts/update.sh`) without anyone remembering to. Returns the
 * backup's name, or null when there was nothing to protect. `finishUpdate` follows.
 */
export async function backUpBeforeUpdate(config: BackupConfig, keep: number, now = Date.now()) {
  // A new server has nothing to lose yet.
  if (!(await hasThrowData(config.databaseUrl))) return null;
  const state = await readState(config);
  const previous = await lastVersion(config);
  const { latestMigration } = await databaseInfo(config.databaseUrl);
  const known = await latestKnownMigration(config.migrationsFolder);
  const pending = (latestMigration ?? 0) < known;
  const newVersion = Boolean(
    config.appVersion && previous !== null && previous !== config.appVersion,
  );
  if (!pending && !newVersion) return null;

  const update = `${latestMigration ?? 0} to ${known}, ${previous} to ${config.appVersion}`;
  const existing = await backupOf(config, update, state, previous, now);
  if (existing) {
    if (state.made?.name !== existing)
      await writeUpdateState(config, { ...state, made: { name: existing, update } });
    return null;
  }

  if (!(await destinationStatus(config)).persistent) {
    console.warn(
      `${config.backupsDir} is inside the container: this backup is deleted when the container ` +
        'is replaced. Mount a volume there (see docs/backups.md).',
    );
  }
  const name = await createBackup(config, { kind: 'update', includeAttachments: false });
  await writeUpdateState(config, { ...state, made: { name, update } });
  await pruneBackups(config.backupsDir, 'update', keep);
  return name;
}

/**
 * Notes that this version has the database: from here on its data changes. At every start, since
 * without a release's version nothing else tells one that migrated from one that did not.
 */
export async function finishUpdate(config: BackupConfig, now = new Date()) {
  const version = config.appVersion ?? UNRELEASED;
  if (version !== (await lastVersion(config)))
    await writeNote(config.backupsDir, LAST_VERSION, `${version}\n`).catch((error: unknown) =>
      console.warn('Could not note the version beside the backups', error),
    );
  await writeUpdateState(config, { version, made: null, finishedAt: now.toISOString() });
}
