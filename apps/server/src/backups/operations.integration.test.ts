import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAside } from '../attachments/storage';
import { migrationsFolder } from '../db/migrations';
import { DATABASE, extractFile, openArchive } from './archive';
import { backUpBeforeUpdate } from './beforeUpdate';
import { createBackup, restoreBackup } from './operations';
import { type BackupConfig, listBackups, pruneAfterBackup } from './store';
import { ZipWriter } from './zip';

const lasting = vi.hoisted(() => ({ value: true }));
vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => lasting.value }));

/** Backs up and restores real databases with the real pg_dump, pg_restore and psql. */
const base = process.env.THROW_TEST_POSTGRES;
const FILE = '0199a0a0-0000-7000-8000-00000000000a';
const connect = (url: string) => postgres(url, { max: 1, onnotice: () => {} });

describe.skipIf(!base)('backing up and restoring attachments', () => {
  const suffix = randomBytes(6).toString('hex');
  const databases = [`throw_test_${suffix}`, `throw_test_${suffix}_new`];
  const urlOf = (name: string) => {
    const url = new URL(base!);
    url.pathname = `/${name}`;
    return url.href;
  };
  const [workspace, project, status, task] = Array.from({ length: 4 }, () => randomUUID());
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let dir: string;
  let config: BackupConfig;

  const file = (from = config) => join(from.attachmentsDir, FILE);
  const content = (from = config) => readFile(file(from), 'utf8').catch(() => null);
  const listed = async () => (await sql`SELECT id FROM attachments`).map(({ id }) => id);
  const at = (name: string) => join(config.backupsDir, name);

  beforeAll(async () => {
    control = connect(base!);
    for (const name of databases) await control.unsafe(`CREATE DATABASE "${name}"`);
    dir = await mkdtemp(join(tmpdir(), 'throw-restore-'));
    config = {
      databaseUrl: urlOf(databases[0]!),
      attachmentsDir: join(dir, 'attachments'),
      backupsDir: join(dir, 'backups'),
      migrationsFolder,
      secret: 'a-secret',
      appVersion: '0.5.0',
    };
    await mkdir(config.attachmentsDir);
    sql = connect(config.databaseUrl);
    await migrate(drizzle(sql), { migrationsFolder });
    await sql`INSERT INTO "user" (id, name, email) VALUES ('ada', 'Ada', 'ada@example.com')`;
    await sql`INSERT INTO workspaces (id, name, position) VALUES (${workspace!}, 'Work', 'a0')`;
    await sql`INSERT INTO projects (id, workspace_id, name, key, color, position)
      VALUES (${project!}, ${workspace!}, 'Site', 'ST', 'teal', 'a0')`;
    await sql`INSERT INTO statuses (id, workspace_id, project_id, name, category, position, is_default)
      VALUES (${status!}, ${workspace!}, ${project!}, 'Next', 'active', 'a0', true)`;
    await sql`INSERT INTO tasks (id, workspace_id, project_id, status_id, number, title, position, priority)
      VALUES (${task!}, ${workspace!}, ${project!}, ${status!}, 1, 'Ship', 'a0', 1)`;
  }, 60_000);

  beforeEach(async () => {
    lasting.value = true;
    await rm(config.attachmentsDir, { recursive: true, force: true });
    await rm(config.backupsDir, { recursive: true, force: true });
    await mkdir(config.attachmentsDir);
    await mkdir(config.backupsDir);
    await writeFile(file(), 'photo');
    await sql`TRUNCATE attachments`;
    await sql`INSERT INTO attachments
        (id, workspace_id, project_id, task_id, user_id, name, mime_type, kind, size, status)
      VALUES (${FILE}, ${workspace!}, ${project!}, ${task!}, 'ada', 'photo.png', 'image/png', 'image', 5, 'ready')`;
  });

  afterEach(() => void vi.useRealTimers());
  afterAll(async () => {
    await sql?.end();
    for (const name of databases)
      await control?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await control?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const everything = { kind: 'manual', includeAttachments: true } as const;

  it('puts back every row and file, and can undo it', async () => {
    const name = await createBackup(config, everything);
    expect((await listBackups(config))[0]).toMatchObject({
      name,
      tasks: 1,
      includesAttachments: true,
      attachments: 1,
      problem: null,
    });
    await sql`DELETE FROM attachments`;
    await rm(file());
    const outcome = await restoreBackup(config, at(name));
    expect(outcome.missingAttachments).toBe(0);
    expect(await listed()).toEqual([FILE]);
    expect(await content()).toBe('photo');
    // The data it replaced, kept without files.
    const undone = await restoreBackup(config, at(outcome.safetyBackup!));
    expect(undone.manifest.attachments.included).toBe(false);
    expect(await listed()).toEqual([]);
  }, 120_000);

  it('restores onto a new, empty server', async () => {
    const name = await createBackup(config, everything);
    const fresh = {
      ...config,
      databaseUrl: urlOf(databases[1]!),
      attachmentsDir: join(dir, 'new-attachments'),
    };
    expect(await restoreBackup(fresh, at(name))).toMatchObject({
      safetyBackup: null,
      missingAttachments: 0,
    });
    expect(await content(fresh)).toBe('photo');
  }, 120_000);

  it('takes files back that were removed after a backup of the database alone', async () => {
    const name = await createBackup(config, { kind: 'update', includeAttachments: false });
    await sql`DELETE FROM attachments`;
    await setAside(FILE, config.attachmentsDir);
    expect((await restoreBackup(config, at(name))).missingAttachments).toBe(0);
    expect(await content()).toBe('photo');
    await rm(file());
    expect((await restoreBackup(config, at(name))).missingAttachments).toBe(1);
  }, 120_000);

  it('restores a backup from before attachments', async () => {
    // What an earlier release wrote: a version 1 manifest and a dump of an older schema.
    const older = join(dir, 'older-migrations');
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    );
    const entries = journal.entries.filter((entry: { tag: string }) => entry.tag < '0041');
    await mkdir(join(older, 'meta'), { recursive: true });
    await writeFile(join(older, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries)
      await writeFile(
        join(older, `${tag}.sql`),
        await readFile(join(migrationsFolder, `${tag}.sql`)),
      );
    const database = `throw_test_${suffix}_old`;
    databases.push(database);
    await control.unsafe(`CREATE DATABASE "${database}"`);
    const old = connect(urlOf(database));
    await migrate(drizzle(old), { migrationsFolder: older });
    await old`INSERT INTO workspaces (id, name, position) VALUES (${workspace!}, 'Old work', 'a0')`;
    await old.end();
    const from = { ...config, databaseUrl: urlOf(database), migrationsFolder: older };
    const made = await openArchive(
      at(await createBackup(from, { ...everything, includeAttachments: false })),
    );

    const { attachments: _, ...manifest } = { ...made.manifest, formatVersion: 1 };
    const dumpFile = join(dir, 'old.dump');
    await extractFile(made, DATABASE, dumpFile);
    const dump = await readFile(dumpFile);
    expect(manifest.files[DATABASE]!.sha256).toBe(createHash('sha256').update(dump).digest('hex'));
    const path = join(dir, 'version-1.zip');
    const writer = await ZipWriter.create(path);
    await writer.add(DATABASE, dump.length, [dump]);
    const encoded = Buffer.from(JSON.stringify(manifest));
    await writer.add('manifest.json', encoded.length, [encoded]);
    await writer.finish();

    const current = await createBackup(config, everything);
    expect((await restoreBackup(config, path)).missingAttachments).toBe(0);
    expect(await sql`SELECT name FROM workspaces`).toEqual([{ name: 'Old work' }]);
    expect(await listed()).toEqual([]);
    await restoreBackup(config, at(current));
    expect(await listed()).toEqual([FILE]);
  }, 120_000);

  it('changes nothing when the files have nowhere to go, unless told to leave them', async () => {
    const name = await createBackup(config, everything);
    await sql`UPDATE attachments SET name = 'later.png'`;
    await rm(file());
    lasting.value = false;
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/not on a mounted volume/);
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'later.png' }]);
    const outcome = await restoreBackup(config, at(name), { withAttachments: false });
    expect(outcome.missingAttachments).toBe(1);
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
  }, 120_000);

  it('keeps the last whole backup while files are missing', async () => {
    // Names sort by the second they were made in, so each is made on another day.
    vi.useFakeTimers({ toFake: ['Date'] });
    let day = 1;
    const make = () => {
      vi.setSystemTime(new Date(Date.UTC(2027, 0, day++)));
      return createBackup(config, everything);
    };
    const whole = await make();
    await rm(file());
    const partial: string[] = [];
    for (let i = 0; i < 3; i++) {
      partial.push(await make());
      await pruneAfterBackup(config, partial[i]!, 1);
    }
    const kept = await listBackups(config);
    expect(kept.map(({ name }) => name).sort()).toEqual([whole, partial[2]].sort());
    expect(kept.find(({ name }) => name === partial[2])).toMatchObject({
      attachments: 0,
      missingAttachments: 1,
    });
    // The files are back, and so is the usual number.
    await writeFile(file(), 'photo');
    const next = await make();
    await pruneAfterBackup(config, next, 1);
    expect((await listBackups(config)).map(({ name }) => name)).toEqual([next]);
  }, 120_000);

  it('needs no directory for a backup without files', async () => {
    await sql`DELETE FROM attachments`;
    const name = await createBackup(config, { kind: 'manual', includeAttachments: false });
    // As on a server outside a container whose user cannot make `/data/attachments`.
    const blocked = join(dir, 'a-file');
    await writeFile(blocked, '');
    const elsewhere = { ...config, attachmentsDir: join(blocked, 'attachments') };
    expect((await restoreBackup(elsewhere, at(name))).missingAttachments).toBe(0);
  }, 120_000);

  it('leaves the files out of the backup before an update', async () => {
    await backUpBeforeUpdate(config, 2);
    const name = await backUpBeforeUpdate({ ...config, appVersion: '0.6.0' }, 2);
    expect((await openArchive(at(name!))).manifest.attachments).toEqual({
      included: false,
      count: 0,
      bytes: 0,
      missing: 0,
    });
  }, 120_000);
});
