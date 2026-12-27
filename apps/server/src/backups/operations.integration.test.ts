import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removedPath, setAside } from '../attachments/storage';
import { migrationsFolder } from '../db/migrations';
import { DATABASE, extractFile, openArchive, writeArchive } from './archive';
import { backUpBeforeUpdate, finishUpdate } from './beforeUpdate';
import { directoryBesideDatabase } from './databaseDisk';
import { createBackup, restoreBackup } from './operations';
import { databaseInfo, dropLeftScratch, restoreDatabase } from './postgres';
import { type BackupConfig, listBackups, pruneAfterBackup } from './store';
import { ZipWriter } from './zip';

const lasting = vi.hoisted(() => ({ value: true }));
vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => lasting.value }));
vi.mock('./lockTimeout', () => ({ LOCK_TIMEOUT_MS: 2000, ANSWER_TIMEOUT_MS: 5000 }));
vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return {
    ...fs,
    statfs: vi.fn(fs.statfs),
    stat: vi.fn(fs.stat),
    writeFile: vi.fn(fs.writeFile),
  };
});
vi.mock('./databaseDisk', async (actual) => {
  const module = await actual<typeof import('./databaseDisk')>();
  return { ...module, directoryBesideDatabase: vi.fn(module.directoryBesideDatabase) };
});
vi.mock('./postgres', async (actual) => {
  const module = await actual<typeof import('./postgres')>();
  return { ...module, restoreDatabase: vi.fn(module.restoreDatabase) };
});
const { stat: realStat, writeFile: realWriteFile } =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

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
    // A restored backup may have brought history.
    await sql`TRUNCATE attachments, task_activity`;
    await sql`INSERT INTO attachments
        (id, workspace_id, project_id, task_id, user_id, name, mime_type, kind, size, status)
      VALUES (${FILE}, ${workspace!}, ${project!}, ${task!}, 'ada', 'photo.png', 'image/png', 'image', 5, 'ready')`;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(statfs).mockReset();
  });
  afterAll(async () => {
    await sql?.end();
    for (const name of databases)
      await control?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await control?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const everything = { kind: 'manual', includeAttachments: true } as const;
  const databaseOnly = { kind: 'manual', includeAttachments: false } as const;
  const MB = 1024 * 1024;
  /** Says a disk has this much left, without filling one. */
  const free = (megabytes: number) =>
    vi.mocked(statfs).mockResolvedValue({ bavail: megabytes, bsize: MB } as never);
  const safetyBackups = async () =>
    (await listBackups(config))
      .filter(({ kind }) => kind === 'pre-restore')
      .map(({ name }) => name);
  /** The restores under way in other test files, which run beside this one on the same Postgres. */
  const othersRestoring = async () =>
    (
      await control`
        SELECT application_name AS name FROM pg_stat_activity
        WHERE application_name LIKE 'throw_restore_%' AND datname NOT LIKE ${`throw_test_${suffix}%`}`
    ).map(({ name }) => name as string);
  /** The databases and roles a restore works in, which none may leave behind. */
  const scratch = async () => {
    // Before and after, as one may start or end meanwhile.
    const others = await othersRestoring();
    const found = await control`
      SELECT datname AS name FROM pg_database WHERE datname LIKE 'throw_restore_%'
      UNION ALL SELECT rolname FROM pg_roles WHERE rolname LIKE 'throw_restore_%'`;
    others.push(...(await othersRestoring()));
    return found.map(({ name }) => name as string).filter((name) => !others.includes(name));
  };
  /** A session that has a table in use until it is ended. */
  async function hold(statement: string) {
    const holder = connect(config.databaseUrl);
    await holder.unsafe(`BEGIN; ${statement}`);
    return holder;
  }
  /** An archive around a dump that is none, with all its checksums right. */
  async function nonsense() {
    const dumpFile = join(dir, 'nonsense');
    await writeFile(dumpFile, 'nonsense');
    const path = join(dir, `nonsense-${randomUUID()}.zip`);
    await writeArchive(path, {
      kind: 'manual',
      createdAt: new Date(),
      appVersion: null,
      secret: 'a-secret',
      database: { postgres: '17', migrations: 1, latestMigration: 1, users: 1, tasks: 1, size: 1 },
      dumpFile,
      attachments: null,
    });
    return path;
  }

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
      backupsDir: join(dir, 'new-backups'),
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

  /** A new database as a release before some migration left it. */
  async function olderDatabase(id: string, isOlder: (tag: string, last: string) => boolean) {
    const older = join(dir, `${id}-migrations`);
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    );
    const last = journal.entries.at(-1).tag as string;
    const entries = journal.entries.filter(({ tag }: { tag: string }) => isOlder(tag, last));
    await mkdir(join(older, 'meta'), { recursive: true });
    await writeFile(join(older, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries)
      await writeFile(
        join(older, `${tag}.sql`),
        await readFile(join(migrationsFolder, `${tag}.sql`)),
      );
    const database = `throw_test_${suffix}_${id}`;
    databases.push(database);
    await control.unsafe(`CREATE DATABASE "${database}"`);
    const old = connect(urlOf(database));
    await migrate(drizzle(old), { migrationsFolder: older });
    return { older, database, old };
  }

  it('restores a backup from before attachments', async () => {
    // What an earlier release wrote: a version 1 manifest and a dump of an older schema.
    const { older, database, old } = await olderDatabase('old', (tag) => tag < '0041');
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
    await finishUpdate(config);
    const name = await backUpBeforeUpdate({ ...config, appVersion: '0.6.0' }, 2);
    expect((await openArchive(at(name!))).manifest.attachments).toEqual({
      included: false,
      count: 0,
      bytes: 0,
      missing: 0,
    });
  }, 120_000);

  it('gives up on a table that something else holds for good', async () => {
    const name = await createBackup(config, databaseOnly);
    const writer = await hold('LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE');
    await expect(createBackup(config, databaseOnly))
      .rejects.toThrow(/lock timeout/)
      .finally(() => writer.end());
    // Reading a table is enough to keep a restore from emptying it.
    const reader = await hold('SELECT 1 FROM tasks');
    await expect(restoreBackup(config, at(name)))
      .rejects.toThrow(/lock timeout/)
      .finally(() => reader.end());
    expect(await listed()).toEqual([FILE]);
  }, 40_000);

  it('keeps the copies from before earlier restores when a restore fails', async () => {
    const name = await createBackup(config, databaseOnly);
    await restoreBackup(config, at(name));
    const kept = await safetyBackups();
    expect(kept).toHaveLength(1);
    // Damaged where only loading it shows.
    const bad = await nonsense();
    for (let i = 0; i < 3; i++)
      await expect(restoreBackup(config, bad)).rejects.toThrow(/pg_restore failed/);
    expect(await safetyBackups()).toEqual(kept);
    // Refused halfway through replacing the rows, which are then still the same as before.
    await sql`ALTER TABLE tasks ADD CONSTRAINT broken CHECK (false) NOT VALID`;
    try {
      for (let i = 0; i < 3; i++)
        await expect(restoreBackup(config, at(name))).rejects.toThrow(/psql failed/);
    } finally {
      await sql`ALTER TABLE tasks DROP CONSTRAINT broken`;
    }
    expect(await listed()).toEqual([FILE]);
    expect(await safetyBackups()).toEqual(kept);
  }, 60_000);

  it('keeps the copy from before the tables were migrated when the restore is undone', async () => {
    const name = await createBackup(config, databaseOnly);
    const { database, old } = await olderDatabase('behind', (tag, last) => tag !== last);
    const behind = { ...config, databaseUrl: urlOf(database) };
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await old`ALTER TABLE tasks ADD CONSTRAINT broken CHECK (false) NOT VALID`;
      await expect(restoreBackup(behind, at(name))).rejects.toThrow(/psql failed/);
    } finally {
      await old.end();
    }
    // The rows are back, in tables that are no longer what they were.
    const [kept, ...others] = await safetyBackups();
    expect(others).toEqual([]);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining(kept!));
  }, 60_000);

  it('has Postgres let go of the tables soon after a restore whose container is gone', async () => {
    const name = await createBackup(config, databaseOnly);
    // Only a lost network shows it, so this reads what the session that holds the locks has set.
    await sql.unsafe(`
      CREATE FUNCTION say_timeouts() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'quiet for %, unanswered for %',
        current_setting('tcp_keepalives_idle'), current_setting('tcp_user_timeout'); END $$;
      CREATE TRIGGER say BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION say_timeouts()`);
    try {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(
        /quiet for 20s?, unanswered for 50(s|000)/,
      );
    } finally {
      await sql`DROP FUNCTION say_timeouts() CASCADE`;
    }
  }, 30_000);

  it('gives up on a held table also when its connection was cut off on the way', async () => {
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const workDir = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(workDir, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    let holder: postgres.Sql | undefined;
    const restoring = restoreDatabase(config.databaseUrl, dumpFile, {
      workDir,
      migrationsFolder,
      beforeReplace: async () => {
        await control`
          SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = ${databases[0]!} AND application_name LIKE 'throw_restore_%'`;
        holder = await hold('LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE');
      },
    });
    await expect(restoring)
      .rejects.toThrow()
      .finally(() => holder?.end());
    expect(await listed()).toEqual([FILE]);
    expect(await scratch()).toEqual([]);
  }, 30_000);

  /** Another way to this file's database, which can be cut without touching Postgres itself. */
  async function proxied(cutAt?: RegExp) {
    const real = new URL(config.databaseUrl);
    const sockets: Socket[] = [];
    let away = false;
    const proxy = createServer((client) => {
      if (away) return void client.on('error', () => {}).end();
      const server = createConnection(Number(real.port || 5432), real.hostname);
      for (const socket of [client, server]) sockets.push(socket.on('error', () => {}));
      client.on('data', (data) => cutAt?.test(data.toString('latin1')) && cut(true));
      client.pipe(server).pipe(client);
    }).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const url = new URL(real);
    url.hostname = '127.0.0.1';
    url.port = String((proxy.address() as AddressInfo).port);
    /** One that `listens` on takes connections all the same, and closes them. */
    const cut = (listens = false) => {
      away = true;
      if (!listens) proxy.close();
      for (const socket of sockets) socket.destroy();
    };
    return { url: url.href, cut };
  }

  it.each([
    ['restore', 'Postgres', false],
    ['query', 'Postgres', false],
    ['restore', 'only what is behind a proxy', true],
    ['query', 'only what is behind a proxy', true],
  ])(
    'ends when a %s waits for an answer and %s goes away',
    async (kind, _, listens) => {
      const archive = await openArchive(at(await createBackup(config, databaseOnly)));
      const workDir = await mkdtemp(join(dir, 'work-'));
      const dumpFile = join(workDir, DATABASE);
      await extractFile(archive, DATABASE, dumpFile);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { url, cut } = await proxied();
      const holder = await hold('LOCK TABLE drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE');
      try {
        const outcome = (
          kind === 'restore'
            ? restoreDatabase(url, dumpFile, { workDir, migrationsFolder, migrated: true })
            : databaseInfo(url)
        ).then(
          () => 'done',
          () => 'failed',
        );
        const waiting = () => control`
          SELECT 1 FROM pg_locks JOIN pg_database ON pg_database.oid = database
          WHERE datname = ${databases[0]!} AND NOT granted`;
        await expect
          .poll(async () => (await waiting()).length, { timeout: 15_000, interval: 50 })
          .toBe(1);
        cut(listens);
        const never = new Promise((resolve) => setTimeout(resolve, 20_000, 'still running'));
        expect(await Promise.race([outcome, never])).toBe('failed');
      } finally {
        cut();
        await holder.end();
        logged.mockRestore();
      }
      expect(await listed()).toEqual([FILE]);
      // Nobody could clear up after the restore. The next look does.
      await expect
        .poll(
          async () => {
            await dropLeftScratch(config.databaseUrl);
            return scratch();
          },
          { timeout: 10_000 },
        )
        .toEqual([]);
    },
    60_000,
  );

  it('ends when only what is behind a proxy goes away while a restore clears up', async () => {
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const workDir = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(workDir, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, cut } = await proxied(/DROP DATABASE/);
    try {
      const restored = restoreDatabase(url, dumpFile, { workDir, migrationsFolder }).then(
        () => 'done',
      );
      const never = new Promise((resolve) => setTimeout(resolve, 30_000, 'still running'));
      expect(await Promise.race([restored, never])).toBe('done');
      // Neither the database nor its role could be dropped.
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      cut();
      logged.mockRestore();
    }
    await dropLeftScratch(config.databaseUrl);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('makes no safety backup for a restore onto tables that do not match', async () => {
    const name = await createBackup(config, databaseOnly);
    await sql`CREATE TABLE operators_own (a int)`;
    try {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/tables do not match/);
    } finally {
      await sql`DROP TABLE operators_own`;
    }
    expect(await safetyBackups()).toEqual([]);
  }, 30_000);

  it('moves no file that a backup names by a path', async () => {
    const outside = join(dir, 'outside');
    const database = `throw_test_${suffix}_harm`;
    databases.push(database);
    await control.unsafe(`CREATE DATABASE "${database}"`);
    const harm = connect(urlOf(database));
    await migrate(drizzle(harm), { migrationsFolder });
    await harm`CREATE TABLE named (id text, status text, deleted_at timestamptz)`;
    await harm`INSERT INTO named VALUES ('../outside', 'ready', NULL)`;
    await harm`DROP TABLE attachments CASCADE`;
    await harm`ALTER TABLE named RENAME TO attachments`;
    await harm.end();
    const name = await createBackup({ ...config, databaseUrl: urlOf(database) }, databaseOnly);
    // `.removed/../outside` would go to `../outside`.
    await mkdir(join(config.attachmentsDir, '.removed'));
    await writeFile(join(config.attachmentsDir, 'outside'), 'mine');
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/attachments are damaged/);
    expect(await readFile(outside, 'utf8').catch(() => null)).toBeNull();
    expect(await listed()).toEqual([FILE]);
  }, 60_000);

  it('does not start a restore that the disk has no room for', async () => {
    await writeFile(file(), Buffer.alloc(64 * MB));
    const name = await createBackup(config, everything);
    await sql`UPDATE attachments SET name = 'later.png'`;
    const unchanged = async () => {
      expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'later.png' }]);
      expect(await safetyBackups()).toEqual([]);
      expect(await scratch()).toEqual([]);
    };
    // For the database, which is there several times over for a while.
    free(50);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    await unchanged();
    // And for the files on top, when they go to the same disk.
    await rm(file());
    free(180);
    await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
    await unchanged();
    expect(await content()).toBeNull();
    expect(
      (await restoreBackup(config, at(name), { withAttachments: false })).safetyBackup,
    ).toBeTruthy();
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
  }, 60_000);

  it('starts once as much is free as it said it needs', async () => {
    const name = await createBackup(config, databaseOnly);
    await sql`UPDATE attachments SET name = 'later.png'`;
    free(1);
    const refusal = await restoreBackup(config, at(name)).catch((error: Error) => error.message);
    const needed = Number(/needs about (\d+) MB of free space/.exec(String(refusal))?.[1]);
    // One more, as the database may have grown a little since: autovacuum adds to it.
    free(needed + 1);
    await restoreBackup(config, at(name));
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
  }, 60_000);

  it('asks for the room that Postgres needs for its log as well', async () => {
    const name = await createBackup(config, databaseOnly);
    const { size } = (await openArchive(at(name))).manifest.database;
    await sql`UPDATE attachments SET name = 'later.png'`;
    const refused = async () => {
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
      expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'later.png' }]);
      expect(await safetyBackups()).toEqual([]);
      expect(await scratch()).toEqual([]);
    };
    // Ten times the size and the safety backup, but not the dump, beside what always stays free.
    vi.mocked(statfs).mockResolvedValue({ bavail: 11 * size! + 32 * MB, bsize: 1 } as never);
    await refused();
    // Checked again once the scratch database is there, of more than 8 MB. The rest takes eight
    // times that.
    vi.mocked(statfs).mockResolvedValueOnce({ bavail: 1000, bsize: MB } as never);
    vi.mocked(statfs).mockResolvedValue({ bavail: size! + (62 + 32) * MB, bsize: 1 } as never);
    await refused();
  }, 60_000);

  /** The same backup as a release up to 0.5.4 made it, which did not note the size of its data. */
  async function unsized(name: string) {
    const made = await openArchive(at(name));
    const { size, ...database } = made.manifest.database;
    expect(size).toBeGreaterThan(MB);
    const dumpFile = join(dir, 'unsized.dump');
    await extractFile(made, DATABASE, dumpFile);
    const path = join(dir, `unsized-${randomUUID()}.zip`);
    await writeArchive(path, {
      kind: 'manual',
      createdAt: new Date(),
      appVersion: '0.5.4',
      secret: 'a-secret',
      database,
      dumpFile,
      attachments: null,
    });
    return path;
  }
  const liveSize = async () =>
    Number((await sql`SELECT pg_database_size(current_database()) AS size`)[0]!.size);
  /** Runs `make` with that much history in the database: small rows with many indexes. */
  async function withHistory<T>(rows: number, make: () => Promise<T>) {
    await sql`
      INSERT INTO task_activity (id, workspace_id, project_id, task_id, user_id, kind, changes)
      SELECT gen_random_uuid(), ${workspace!}, ${project!}, ${task!}, 'ada', 'updated', '[]'::jsonb
      FROM generate_series(1, ${rows}::int)`;
    try {
      return await make();
    } finally {
      await sql`TRUNCATE task_activity`;
    }
  }
  /**
   * A disk with this much free before a restore, which its dump and what it loads then take: that
   * twice, as Postgres logs it too. Says how large the scratch database was at most.
   */
  function disk(bytes: number) {
    const seen = { loaded: 0 };
    vi.mocked(statfs).mockImplementation(async () => {
      const [scratchDatabase] = await control`
        SELECT pg_database_size(found.oid) AS size FROM pg_database AS found
        JOIN pg_stat_activity AS live ON live.application_name = found.datname
        WHERE live.datname = ${databases[0]!}`.catch(() => []);
      const loaded = Number(scratchDatabase?.size ?? 0);
      seen.loaded = Math.max(seen.loaded, loaded);
      let dumps = 0;
      for (const work of await readdir(at('.tmp')).catch(() => []))
        dumps += (await realStat(join(at('.tmp'), work, DATABASE)).catch(() => null))?.size ?? 0;
      return { bavail: Math.floor(bytes - dumps - 2 * loaded), bsize: 1 } as never;
    });
    return seen;
  }
  /**
   * Runs `make` with a table whose row takes too long to load into a scratch database. pg_restore
   * loads the tables by name, so a backup made meanwhile waits there with its history loaded and
   * no index built, however fast the machine is. It waits as long as a test may take, so a test
   * whose restore is not stopped there fails.
   */
  async function withEndlessLoad<T>(make: () => Promise<T>) {
    await sql`
      CREATE FUNCTION wait_in_scratch() RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        IF current_database() LIKE 'throw_restore_%' THEN
          PERFORM pg_sleep(60);
          RAISE EXCEPTION 'Nothing stopped the load';
        END IF;
        RETURN true;
      END $$`;
    try {
      await sql`CREATE TABLE task_activity_wait (waited boolean CHECK (wait_in_scratch()))`;
      await sql`INSERT INTO task_activity_wait VALUES (true)`;
      return await make();
    } finally {
      await sql`DROP TABLE IF EXISTS task_activity_wait`;
      await sql`DROP FUNCTION wait_in_scratch`;
    }
  }
  const refusal = (path: string) =>
    restoreBackup(config, path).then(
      () => 'restored',
      (error: Error) => error.message,
    );

  it('restores a small backup that does not say its size on a server that has grown', async () => {
    const path = await unsized(await createBackup(config, databaseOnly));
    await withHistory(120_000, async () => {
      const live = await liveSize();
      expect(live).toBeGreaterThan(40 * MB);
      // The safety backup may take as much as the live data does. The rest is for the small backup.
      disk(live + 150 * MB);
      await restoreBackup(config, path);
    });
    expect(await listed()).toEqual([FILE]);
  }, 60_000);

  it('does not load a backup that does not say its size and is too large', async () => {
    // Its dump says little: it is a hundredth of what it holds.
    await sql`UPDATE tasks SET description = to_jsonb(repeat('lorem ipsum ', 8000000))`;
    const path = await unsized(await createBackup(config, databaseOnly));
    await sql`UPDATE tasks SET description = NULL`;
    await sql`VACUUM FULL tasks`;
    expect((await realStat(path)).size).toBeLessThan(3 * MB);
    await sql`UPDATE attachments SET name = 'later.png'`;
    disk(120 * MB);
    vi.mocked(restoreDatabase).mockClear();
    expect(await refusal(path)).toMatch(/MB of free space/);
    expect(restoreDatabase).not.toHaveBeenCalled();
    expect(await safetyBackups()).toEqual([]);
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'later.png' }]);
  }, 60_000);

  it('asks for the room that text which repeats itself takes once it is written out', async () => {
    await sql`UPDATE tasks SET description = to_jsonb(repeat('lorem ipsum ', 16000000))`;
    const name = await createBackup(config, databaseOnly);
    const { size } = (await openArchive(at(name))).manifest.database;
    await sql`UPDATE tasks SET description = NULL`;
    await sql`VACUUM FULL tasks`;
    // Ten times what it takes in the database, and less than its 183 MB of text.
    const room = 10 * size! + 60 * MB;
    expect(room).toBeLessThan(220 * MB);
    disk(room);
    expect(await refusal(at(name))).toMatch(/about \d+ MB of free space/);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('names room that is enough also for text that repeats itself', async () => {
    await sql`UPDATE tasks SET description = to_jsonb(repeat('lorem ipsum ', 16000000))`;
    const name = await createBackup(config, databaseOnly);
    await sql`UPDATE tasks SET description = NULL`;
    await sql`VACUUM FULL tasks`;
    // Not even enough for its dump.
    disk(31 * MB);
    const needed = Number(/about (\d+) MB of free space/.exec(await refusal(at(name)))?.[1]);
    expect(needed).toBeGreaterThan(183);
    // One more, as the live database may have grown a little since.
    disk((needed + 1) * MB);
    expect(await refusal(at(name))).toBe('restored');
    await sql`UPDATE tasks SET description = NULL`;
    await sql`VACUUM FULL tasks`;
  }, 60_000);

  it('stops loading a backup once the rest of the restore would not fit', async () => {
    const { path, size } = await withHistory(100_000, () =>
      withEndlessLoad(async () => ({
        size: await liveSize(),
        path: await unsized(await createBackup(config, databaseOnly)),
      })),
    );
    await sql`UPDATE attachments SET name = 'later.png'`;
    const seen = disk(200 * MB);
    expect(await refusal(path)).toMatch(/MB of free space/);
    expect(seen.loaded).toBeGreaterThan(0);
    expect(seen.loaded).toBeLessThan(0.8 * size);
    expect(await scratch()).toEqual([]);
    expect(await safetyBackups()).toEqual([]);
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'later.png' }]);
  }, 60_000);

  it('names room that is enough also for a backup that does not say its size', async () => {
    const path = await withHistory(30_000, async () =>
      unsized(await createBackup(config, databaseOnly)),
    );
    // Refused before it loads, and while or after it does.
    for (const megabytes of [47, 150]) {
      await sql`UPDATE attachments SET name = 'later.png'`;
      disk(megabytes * MB);
      const needed = Number(/(\d+) MB of free space/.exec(await refusal(path))?.[1]);
      expect(needed).toBeGreaterThan(megabytes);
      // One more, as the live database may have grown a little since.
      disk((needed + 1) * MB);
      expect(await refusal(path)).toBe('restored');
      expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
    }
  }, 60_000);

  it('looks for the room of Postgres on the disk that Postgres is on', async () => {
    const name = await createBackup(config, databaseOnly);
    const later = () => sql`UPDATE attachments SET name = 'later.png'`;
    const restored = async () => (await sql`SELECT name FROM attachments`)[0]!.name === 'photo.png';
    await later();
    // Room for what is written beside the backups, and not for all that Postgres takes.
    let besideFiles = 1000;
    vi.mocked(statfs).mockImplementation(
      async (path) =>
        ({
          bavail: path === config.attachmentsDir ? besideFiles : 100,
          bsize: MB,
          blocks: path === config.attachmentsDir ? 2000 : 1000,
        }) as never,
    );
    // It is one disk here, which `requireRoom` would see.
    vi.mocked(stat).mockImplementation(async (path, ...options) => {
      const info = await realStat(path, ...options);
      return path === config.attachmentsDir ? Object.assign(info, { dev: -1 }) : info;
    });
    try {
      // Nothing says that Postgres is elsewhere.
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(config.attachmentsDir);
      besideFiles = 80;
      await expect(restoreBackup(config, at(name))).rejects.toThrow(/MB of free space/);
      expect(await restored()).toBe(false);
      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(config.attachmentsDir);
      besideFiles = 1000;
      await restoreBackup(config, at(name));
      expect(await restored()).toBe(true);

      await later();
      vi.mocked(directoryBesideDatabase).mockResolvedValueOnce(null);
      besideFiles = 0;
      await restoreBackup(config, at(name));
      expect(await restored()).toBe(true);
    } finally {
      vi.mocked(stat).mockImplementation(realStat);
    }
  }, 60_000);

  it('loses nothing to a restore that is killed halfway, and clears up after it', async () => {
    const name = await createBackup(config, databaseOnly);
    // Removed since: the file is set aside, and the restored rows will need it.
    await sql`DELETE FROM attachments`;
    await setAside(FILE, config.attachmentsDir);
    // It gets as far as emptying the tables, and waits there.
    const reader = await hold('SELECT 1 FROM tasks');
    const restore = spawn(
      'node_modules/.bin/tsx',
      ['src/backups/cli.ts', 'restore', at(name), '--yes'],
      {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          DATABASE_URL: config.databaseUrl,
          BACKUPS_DIR: config.backupsDir,
          ATTACHMENTS_DIR: config.attachmentsDir,
        },
      },
    );
    const ended = new Promise((resolve) => restore.once('exit', resolve));
    try {
      await expect
        .poll(
          async () =>
            (
              await control`
                SELECT 1 FROM pg_locks JOIN pg_database ON pg_database.oid = database
                WHERE datname = ${databases[0]!} AND NOT granted`
            ).length,
          { timeout: 40_000, interval: 100 },
        )
        .toBe(1);
      // Already back in its place: once the rows are in, nobody may be left to do it.
      expect(await content()).toBe('photo');
    } finally {
      process.kill(-restore.pid!, 'SIGKILL');
      await ended;
      await reader.end();
    }
    expect(await listed()).toEqual([]);
    expect(await sql`SELECT title FROM tasks`).toEqual([{ title: 'Ship' }]);
    expect(await scratch()).toHaveLength(2);

    expect((await restoreBackup(config, at(name))).missingAttachments).toBe(0);
    expect(await scratch()).toEqual([]);
    expect(await listed()).toEqual([FILE]);
    expect(await content()).toBe('photo');
    expect(
      await readFile(removedPath(FILE, config.attachmentsDir), 'utf8').catch(() => null),
    ).toBeNull();
  }, 90_000);

  it('clears up after a killed restore at the next start, but not one still under way', async () => {
    const [left, used] = ['a', 'b'].map((id) => `throw_restore_${id}${suffix.slice(1)}`);
    let monitor: postgres.Sql | undefined;
    for (const name of [left, used]) {
      await control.unsafe(`CREATE ROLE "${name}"`);
      await control.unsafe(`CREATE DATABASE "${name}" OWNER "${name}"`);
    }
    // As another server's restore on the same Postgres is seen, whatever a URL calls itself.
    const restoring = postgres(urlOf(databases[1]!), {
      max: 1,
      connection: { application_name: used! },
    });
    try {
      await restoring`SELECT 1`;
      // Someone else's connection to one, such as a monitor's, does not make it one in use.
      monitor = postgres(urlOf(left!), { max: 1, onnotice: () => {} });
      await monitor`SELECT 1`;
      await dropLeftScratch(config.databaseUrl);
      expect(await scratch()).toEqual([used, used]);
    } finally {
      await monitor?.end();
      await restoring.end();
    }
    await expect
      .poll(async () => {
        await dropLeftScratch(config.databaseUrl);
        return scratch();
      })
      .toEqual([]);
  }, 30_000);

  it('never takes the scratch database of a restore that starts or runs meanwhile', async () => {
    const name = await createBackup(config, databaseOnly);
    await sql`UPDATE attachments SET name = 'later.png'`;
    let restoring = true;
    let besideScratch = 0;
    // As the server's look each minute, only all the time.
    const look = async () => {
      while (restoring) {
        const [before] = await scratchInUse();
        await dropLeftScratch(config.databaseUrl);
        if (before && (await scratchInUse()).includes(before)) besideScratch += 1;
      }
    };
    /** Of this file's restore: it holds a connection to this file's database by that name. */
    const scratchInUse = async () =>
      (
        await control`
          SELECT found.datname AS name FROM pg_database AS found
          JOIN pg_stat_activity AS live ON live.application_name = found.datname
          WHERE live.datname = ${databases[0]!}`
      ).map(({ name }) => name as string);
    const restored = restoreBackup(config, at(name)).finally(() => {
      restoring = false;
    });
    await Promise.all([restored, look()]);
    expect(besideScratch).toBeGreaterThan(0);
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('never takes a scratch database that is loading after the connection naming it was cut', async () => {
    const name = await withHistory(100_000, () => createBackup(config, databaseOnly));
    await sql`UPDATE attachments SET name = 'later.png'`;
    let restoring = true;
    let looks = 0;
    const loading = async () =>
      (
        await control`
          SELECT datname AS name FROM pg_stat_activity
          WHERE state = 'active' AND datname LIKE 'throw_restore_%' AND datname IN (SELECT application_name FROM pg_stat_activity
              WHERE datname = ${databases[0]!})`
      )[0]?.name as string | undefined;
    const cutAndLook = async () => {
      let name: string | undefined;
      while (restoring && !name) name = await loading();
      // Only that one, which is idle. The dump goes on loading.
      const cut = await control`
        SELECT pg_terminate_backend(pid, 1000) AS done FROM pg_stat_activity
        WHERE datname = ${databases[0]!} AND application_name = ${name ?? ''}`;
      expect(cut).toEqual([{ done: true }]);
      do {
        await dropLeftScratch(config.databaseUrl);
        looks += 1;
      } while (restoring);
    };
    const restored = refusal(at(name)).finally(() => {
      restoring = false;
    });
    const [outcome] = await Promise.all([restored, cutAndLook()]);
    expect(looks).toBeGreaterThan(0);
    expect(outcome).toBe('restored');
    expect(await sql`SELECT name FROM attachments`).toEqual([{ name: 'photo.png' }]);
    expect(await scratch()).toEqual([]);
  }, 60_000);

  it('has Postgres let go of a scratch database soon after what loads it is gone', async () => {
    const archive = await openArchive(at(await createBackup(config, databaseOnly)));
    const workDir = await mkdtemp(join(dir, 'work-'));
    const dumpFile = join(workDir, DATABASE);
    await extractFile(archive, DATABASE, dumpFile);
    // Only a lost network shows it, so this reads what any session in that database starts with.
    const found: unknown[] = [];
    await restoreDatabase(config.databaseUrl, dumpFile, {
      workDir,
      migrationsFolder,
      onLoaded: async () => {
        found.push(
          ...(await control`
            SELECT setconfig FROM pg_db_role_setting JOIN pg_database ON pg_database.oid = setdatabase
            JOIN pg_stat_activity AS live ON live.application_name = pg_database.datname
            WHERE live.datname = ${databases[0]!}`),
        );
      },
    });
    expect(found).toEqual([
      {
        setconfig: expect.arrayContaining(['tcp_keepalives_idle=20', 'tcp_user_timeout=50000']),
      },
    ]);
  }, 30_000);

  describe('before an update', () => {
    const next = () => ({ ...config, appVersion: '0.6.0' });
    const updates = async () =>
      (await listBackups(config)).filter(({ kind }) => kind === 'update').map(({ name }) => name);
    const hours = (count: number) => Date.now() + count * 60 * 60 * 1000;

    it('backs up again for a second update soon after the first', async () => {
      // The first start of this release: nothing has run here before.
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      await finishUpdate(config);
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      const first = await backUpBeforeUpdate(next(), 9);
      expect(first).toMatch(/-update\.zip$/);
      await finishUpdate(next(), new Date(Date.now() + 1000));
      // Minutes later a fix for it comes, and the data has changed.
      const second = await backUpBeforeUpdate({ ...config, appVersion: '0.6.1' }, 9);
      expect(second).toMatch(/-update/);
      expect((await updates()).sort()).toEqual([first, second].sort());
    }, 60_000);

    it('makes one for an update that cannot start, not one each time it tries', async () => {
      await finishUpdate(config);
      const name = await backUpBeforeUpdate(next(), 9);
      expect(name).not.toBeNull();
      expect(await backUpBeforeUpdate(next(), 9, hours(5))).toBeNull();
      expect(await updates()).toEqual([name]);
      // Tried again days later, with the old version running in between.
      expect(await backUpBeforeUpdate(next(), 9, hours(72))).not.toBeNull();
      // The old version starts instead, and the data changes.
      await finishUpdate(config, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(next(), 9)).not.toBeNull();
    }, 60_000);

    it('takes the one that the update script has just made, once', async () => {
      const [latest] = await sql`
        DELETE FROM drizzle.__drizzle_migrations
        WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)
        RETURNING hash, created_at`;
      try {
        // An image without a release counts by its migrations alone.
        const unreleased = { ...config, appVersion: null };
        await createBackup(unreleased, { kind: 'update', includeAttachments: false });
        expect(await backUpBeforeUpdate(unreleased, 9)).toBeNull();
        await finishUpdate(unreleased, new Date(Date.now() + 1000));
        expect(await backUpBeforeUpdate(unreleased, 9)).toMatch(/-update/);
      } finally {
        await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${latest!.hash}, ${latest!.created_at})`;
      }
    }, 60_000);

    it('counts an update that ran with these backups turned off', async () => {
      await writeFile(at('.last-version'), '0.5.0\n');
      expect(await backUpBeforeUpdate(next(), 9)).toMatch(/-update/);
      const start = spawnSync('node_modules/.bin/tsx', ['src/db/migrate.ts'], {
        env: {
          ...process.env,
          DATABASE_URL: config.databaseUrl,
          BACKUPS_DIR: config.backupsDir,
          THROW_VERSION: '0.6.0',
          UPDATE_BACKUPS: 'false',
        },
      });
      expect(start.status).toBe(0);
      // It ran, and its data changed. The next release minutes later needs a backup of its own.
      expect(await backUpBeforeUpdate({ ...config, appVersion: '0.6.1' }, 9)).toMatch(/-update/);
      expect(await updates()).toHaveLength(2);
    }, 60_000);

    it('counts a version that an older release could not write down as another one', async () => {
      // What `writeFile` leaves on a full disk.
      await writeFile(at('.last-version'), '');
      expect(await backUpBeforeUpdate(config, 9)).toMatch(/-update/);
      await finishUpdate(config, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
    }, 60_000);

    it('backs up for the update after one whose version did not fit on the disk', async () => {
      await finishUpdate(config);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(writeFile).mockImplementation(async (path) => {
        await realWriteFile(path, '');
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      });
      try {
        await finishUpdate(next());
      } finally {
        vi.mocked(writeFile).mockReset();
      }
      expect(warned).toHaveBeenCalled();
      expect(await readFile(at('.last-version'), 'utf8')).toBe('0.5.0\n');
      expect(await backUpBeforeUpdate({ ...config, appVersion: '0.7.0' }, 9)).toMatch(/-update/);
    }, 60_000);

    it('makes one a day also for an image without a release, unless one that has it ran', async () => {
      await writeFile(at('.last-version'), '0.5.4\n');
      const unreleased = { ...config, appVersion: null };
      await finishUpdate(unreleased);
      const [latest] = await sql`
        DELETE FROM drizzle.__drizzle_migrations
        WHERE created_at = (SELECT max(created_at) FROM drizzle.__drizzle_migrations)
        RETURNING hash, created_at`;
      try {
        expect(await backUpBeforeUpdate(unreleased, 9, Date.now() + 1000)).toMatch(/-update/);
        expect(await backUpBeforeUpdate(unreleased, 9, hours(5))).toBeNull();
        // That release ran again in between, and says no more than this.
        await writeFile(at('.last-version'), '0.5.4\n');
        expect(await backUpBeforeUpdate(unreleased, 9, hours(5))).toMatch(/-update/);
      } finally {
        await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${latest!.hash}, ${latest!.created_at})`;
      }
      // A release that comes after it is another version.
      await finishUpdate(unreleased, new Date(Date.now() + 1000));
      expect(await backUpBeforeUpdate(config, 9)).toMatch(/-update/);
    }, 60_000);

    it('notes a start that nothing says was an update', async () => {
      // An image without a release, whose migrations ran with these backups turned off.
      const now = new Date('2026-10-05T08:00:00Z');
      for (const minutes of [0, 5]) {
        const at = new Date(now.getTime() + minutes * 60_000);
        await finishUpdate({ ...config, appVersion: null }, at);
        const state = JSON.parse(await readFile(join(config.backupsDir, 'update.json'), 'utf8'));
        expect(state).toMatchObject({ made: null, finishedAt: at.toISOString() });
      }
    });

    it('shares the note of the last version with releases from before', async () => {
      await writeFile(at('.last-version'), '0.5.0\n');
      expect(await backUpBeforeUpdate(config, 9)).toBeNull();
      expect(await backUpBeforeUpdate(next(), 9)).toMatch(/-update/);
      // It fails, and that release, which would not note it, may have run since.
      expect(await backUpBeforeUpdate(next(), 9, hours(5))).toMatch(/-update/);
      await finishUpdate(next(), new Date(Date.now() + 1000));
      expect((await readdir(config.backupsDir)).filter((file) => file.endsWith('.tmp'))).toEqual([
        '.tmp',
      ]);
      // Gone back to that release for a while, which notes itself there.
      expect(await readFile(at('.last-version'), 'utf8')).toBe('0.6.0\n');
      await writeFile(at('.last-version'), '0.5.0\n');
      const started = new Date(Date.now() + 1000).getTime();
      expect(await backUpBeforeUpdate(next(), 9, started)).toMatch(/-update/);
      // It fails too, and that release runs on for hours, which nothing says.
      expect(await backUpBeforeUpdate(next(), 9, hours(5))).toMatch(/-update/);
    }, 60_000);

    it('notes the version also when nothing has made the directory yet', async () => {
      const fresh = { ...config, backupsDir: at('not/yet/there') };
      await finishUpdate(fresh);
      expect(await readFile(join(fresh.backupsDir, '.last-version'), 'utf8')).toBe('0.5.0\n');
    });
  });
});
