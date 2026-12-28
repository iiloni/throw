import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { z } from 'zod';
import { connect as openConnection } from '../db/connect';
import type { DatabaseInfo } from './archive';
import { BackupError, CommandError, RolledBackError } from './errors';
import { ANSWER_TIMEOUT_MS, LOCK_TIMEOUT_MS } from './lockTimeout';

/**
 * How soon Postgres lets go of a connection whose other end is gone. One that is cut off, or killed
 * with its machine, does not close its own, and Postgres would keep a restore's locks on every
 * table for two hours, with nobody able to use Throw. Shorter in all than the wait for a lock. Keepalives are for a
 * connection that is quiet. One with an answer still under way sends none, and would be tried for
 * a quarter of an hour without the last of these, in milliseconds.
 */
const LOST_CLIENT = {
  tcp_keepalives_idle: 20,
  tcp_keepalives_interval: 10,
  tcp_keepalives_count: 3,
  tcp_user_timeout: 50_000,
};

const settings = (values: Record<string, number>, set = 'SET') =>
  Object.entries(values)
    .map(([name, value]) => `${set} ${name} = ${value};\n`)
    .join('');

/**
 * Also finds out whether Postgres is there. One that never answers would be waited for without end, as
 * would, over TLS, a proxy that has no Postgres and closes each connection. This gives up instead.
 */
async function applySettings(sql: postgres.Sql) {
  const unanswered = setTimeout(() => void sql.end({ timeout: 0 }), ANSWER_TIMEOUT_MS);
  try {
    await sql.unsafe(settings({ lock_timeout: LOCK_TIMEOUT_MS, ...LOST_CLIENT }));
  } finally {
    clearTimeout(unanswered);
  }
}

/** What this server's connections are called, and those of the Postgres tools that it runs. */
const NAME = 'throw-backup';

// Each step opens its own connection instead of the server's pool: the CLI runs these with
// no server, and a restore points one at a scratch database. It stays open until it is ended:
// a restore's own says that its scratch database is in use (`dropLeftScratch`). The settings
// follow in a statement: a pooler such as PgBouncer refuses a connection that starts with them.
async function connect(url: string, name = NAME) {
  const target = new URL(url);
  // One in the URL would win over the name given here.
  target.searchParams.delete('application_name');
  const sql = openConnection(target.href, {
    max: 1,
    max_lifetime: null,
    onnotice: () => {},
    connection: { application_name: name },
  });
  try {
    await applySettings(sql);
  } catch (error) {
    await close(sql);
    throw error;
  }
  return sql;
}

/**
 * Ends a connection within seconds. One that was cut off while it waited for an answer, and cannot
 * connect again, would otherwise never say that it ended. The restore would never be over, and the
 * server would turn everyone away until it was started again.
 */
const close = (sql: postgres.Sql) => sql.end({ timeout: 5 });

/** The connection as libpq's environment, which keeps the password out of process arguments. */
function connectionEnv(url: string): NodeJS.ProcessEnv {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get('sslmode');
  return {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || '5432',
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
    PGAPPNAME: NAME,
    ...(sslmode ? { PGSSLMODE: sslmode } : {}),
  };
}

function withDatabase(url: string, name: string, login?: { user: string; password: string }) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  if (login) {
    parsed.username = login.user;
    parsed.password = login.password;
  }
  return parsed.toString();
}

/**
 * Tables whose data stays out of archives and out of the data restored from imported
 * archives. Restore truncates the tables, so it also clears any active credentials on the
 * server. Webhooks hold signing secrets, and their delivery queue only means anything to the
 * server that queued it, as does quiet mode, which pauses it (ADR 0015).
 * What agents changed about webhooks and agents goes with the webhooks it names (ADR 0014). GitHub connections hold a webhook secret and perhaps an
 * access token, and their delivery IDs, the projects that follow them and the projects' status
 * rules belong with them (ADR 0017). Invite hashes and their
 * claim history are backed up with accounts (ADR 0018).
 */
export const CREDENTIAL_TABLES = [
  'session',
  'mcp_tokens',
  'mcp_token_agents',
  'oauth_clients',
  'oauth_requests',
  'oauth_tickets',
  'mcp_structure_operations',
  'webhooks',
  'webhook_deliveries',
  'webhook_quiet_modes',
  'agent_changes',
  'github_connections',
  'github_deliveries',
  'project_github_connections',
  'project_github_settings',
] as const;

const WITHOUT_CREDENTIALS = CREDENTIAL_TABLES.map(
  (table) => `--exclude-table-data=public.${table}`,
);

const UNSAFE_ROLE =
  'The database user can make roles or reach the database host’s files or programs, which a backup could misuse. Restore with a superuser, or with a user that has none of those powers.';

const WATCH_MS = 200;

/** Runs a command, and stops it once `allowed` rejects, with what that says. */
function run(
  command: string,
  args: string[],
  url: string,
  {
    allowed,
    onOutput,
    input,
  }: {
    allowed?: () => Promise<unknown>;
    onOutput?: (chunk: Buffer) => void;
    input?: Readable;
  } = {},
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env: connectionEnv(url),
      stdio: [input ? 'pipe' : 'ignore', onOutput ? 'pipe' : 'ignore', 'pipe'],
    });
    // The command says itself what is wrong when it gets less than it needs, or stops reading.
    if (input) pipeline(input, child.stdin!).catch(() => {});
    if (onOutput) child.stdout?.on('data', onOutput);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    let stopped: { reason: unknown } | null = null;
    const watch =
      allowed &&
      setInterval(() => {
        allowed().catch((reason: unknown) => {
          stopped ??= { reason };
          child.kill();
        });
      }, WATCH_MS);
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearInterval(watch);
      reject(
        new BackupError(
          error.code === 'ENOENT'
            ? `${command} is not installed. Backups need the PostgreSQL client tools.`
            : `${command} could not run: ${error.message}`,
        ),
      );
    });
    child.on('close', (code) => {
      clearInterval(watch);
      if (stopped) reject(stopped.reason);
      else if (code === 0) resolve();
      else
        reject(
          new CommandError(`${command} failed: ${stderr.trim() || `exit code ${code}`}`, code),
        );
    });
  });
}

/** Whether the database has been migrated at all. A new server's has not. */
export async function hasThrowData(url: string) {
  const sql = await connect(url);
  try {
    const [row] = await sql<{ found: boolean }[]>`
      SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found`;
    return row?.found === true;
  } finally {
    await close(sql);
  }
}

/** What a backup's manifest says about the database, read when the backup starts. */
export async function databaseInfo(url: string): Promise<DatabaseInfo & { size: number }> {
  if (!(await hasThrowData(url))) throw new BackupError('This server has no data to back up yet.');
  const sql = await connect(url);
  try {
    const [version] = await sql<{ version: string }[]>`
      SELECT current_setting('server_version') AS version`;
    const [migrations] = await sql<{ count: number; latest: string | null }[]>`
      SELECT count(*)::int AS count, max(created_at)::text AS latest
      FROM drizzle.__drizzle_migrations`;
    // Counted for the admin's benefit only, and before this build's migrations have run: a
    // table an older version did not have counts as empty rather than failing the backup.
    const count = async (table: string, where = sql`TRUE`) => {
      const [found] = await sql<{ found: boolean }[]>`
        SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS found`;
      if (!found?.found) return 0;
      const [row] = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total FROM ${sql(table)} WHERE ${where}`;
      return row?.total ?? 0;
    };
    return {
      postgres: version?.version ?? 'unknown',
      migrations: migrations?.count ?? 0,
      latestMigration: migrations?.latest ? Number(migrations.latest) : null,
      users: await count('user'),
      tasks: await count('tasks'),
      size: await databaseSize(sql),
    };
  } finally {
    await close(sql);
  }
}

/** The size on disk in bytes of a database, indexes included: the connection's own, or by name. */
async function databaseSize(sql: postgres.Sql, name?: string) {
  const [row] = await sql<{ size: string }[]>`
    SELECT pg_database_size(${name ?? sql`current_database()`})::text AS size`;
  return Number(row?.size ?? 0);
}

/**
 * What tells where Postgres runs and keeps its data, or null when the database user may not read
 * the files that do. Only a superuser may, like that of the supplied Compose file.
 */
export async function serverPlace(url: string) {
  const sql = await connect(url);
  try {
    const [role] = await sql<{ superuser: boolean }[]>`
      SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`;
    if (!role?.superuser) return null;
    const [place] = await sql<{ bootId: string; mountinfo: string; dataDirectory: string }[]>`
      SELECT pg_read_file('/proc/sys/kernel/random/boot_id', 0, 100) AS "bootId",
        pg_read_file('/proc/self/mountinfo', 0, 1000000) AS mountinfo,
        current_setting('data_directory') AS "dataDirectory"`;
    return place ?? null;
  } finally {
    await close(sql);
  }
}

/**
 * The attachments the database says are here, whose files should be on disk. In a scratch database
 * even a column's type is up to the backup's author, and these ids become paths.
 */
export async function listedAttachments(url: string) {
  const sql = await connect(url);
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM attachments WHERE status = 'ready' AND deleted_at IS NULL`;
    const ids = rows.map((row) => row.id);
    if (!z.array(z.guid()).safeParse(ids).success)
      throw new BackupError('The backup’s attachments are damaged.');
    return ids;
  } finally {
    await close(sql);
  }
}

const journalSchema = z.object({ entries: z.array(z.object({ when: z.number().int() })) });

/** When this build's newest migration was generated. A backup past it came from a newer Throw. */
export async function latestKnownMigration(migrationsFolder: string) {
  const journal = journalSchema.parse(
    JSON.parse(await readFile(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')),
  );
  return Math.max(0, ...journal.entries.map((entry) => entry.when));
}

/** Dumps the whole database in pg_dump's custom format, which is compressed. */
export async function dumpDatabase(url: string, file: string) {
  await run(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      // Electric's publication belongs to the running server, not to the data.
      '--no-publications',
      '--no-subscriptions',
      `--lock-wait-timeout=${LOCK_TIMEOUT_MS}`,
      ...WITHOUT_CREDENTIALS,
      '--file',
      file,
    ],
    url,
  );
  // Reading the dump's table of contents catches one that pg_dump left unfinished.
  await run('pg_restore', ['--list', '--file', '/dev/null', file], url);
  if ((await stat(file)).size === 0) throw new BackupError('pg_dump wrote an empty dump.');
}

/**
 * The size of a dump's rows as text, which is read and not written anywhere. A dump is compressed,
 * and may hold a hundred times its own size.
 */
export async function rowsAsText(url: string, dump: Readable) {
  let bytes = 0;
  await run('pg_restore', ['--data-only', '--file', '-'], url, {
    input: dump,
    onOutput: (chunk) => {
      bytes += chunk.byteLength;
    },
  });
  return bytes;
}

async function publicTables(sql: postgres.Sql) {
  const rows = await sql<{ name: string }[]>`
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`;
  return rows.map((row) => row.name);
}

const SCRATCH = /^throw_restore_[0-9a-f]{12}$/;

/**
 * Drops the scratch databases, and their roles, of restores that were killed before they could:
 * each is a whole copy of everyone's data. A restore under way holds a connection by the name of
 * its own, which other servers on the same Postgres are seen by too, and others to the scratch
 * database, so that losing one of them does not make it look left behind. Anyone else's connection
 * there, or one that a pooler keeps for later, does not make it one in use.
 */
export async function dropLeftScratch(url: string) {
  const sql = await connect(url);
  try {
    const left = await sql<{ name: string; database: boolean }[]>`
      SELECT name, database FROM (
        SELECT datname AS name, true AS database FROM pg_database
        WHERE pg_has_role(current_user, datdba, 'MEMBER')
        UNION ALL
        SELECT rolname, false FROM pg_roles
        WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
      ) AS found
      WHERE name LIKE 'throw_restore_%'
        AND NOT EXISTS (
          SELECT FROM pg_stat_activity
          WHERE name = application_name
            OR name = datname AND application_name = ${NAME}
              AND (state IS DISTINCT FROM 'idle' OR state_change > now() - interval '1 minute'))
      ORDER BY database DESC`;
    for (const { name, database } of left) {
      if (!SCRATCH.test(name)) continue;
      await sql.unsafe(
        database
          ? `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`
          : `DROP ROLE IF EXISTS "${name}"`,
      );
    }
  } finally {
    await close(sql);
  }
}

/**
 * Replaces the database's rows with a dump's, in three steps:
 *
 * 1. Load the dump into a scratch database and migrate it to this build's schema. A damaged
 *    dump or a failing migration stops here, with the live database untouched.
 *    A dump is SQL, and an uploaded one is whatever its author wrote. The server's own role
 *    is usually the cluster's superuser, which could run programs on the database host, so
 *    the dump is loaded, migrated and read back by a role made for this one restore that
 *    owns the scratch database and nothing else.
 * 2. Copy the scratch database's rows out.
 * 3. In one transaction, truncate the live tables and load those rows.
 *
 * The live tables are emptied and refilled rather than dropped and recreated because Electric
 * follows tables by identity. A truncate reaches it through replication and invalidates
 * every shape, so each device re-syncs; a dropped table would leave it serving stale logs.
 */
export async function restoreDatabase(
  url: string,
  dumpFile: string,
  {
    workDir,
    migrationsFolder,
    migrated,
    whileLoading,
    onLoaded,
    beforeReplace,
  }: {
    workDir: string;
    migrationsFolder: string;
    /** Whether the live database has this build's schema already. */
    migrated?: boolean;
    /** Asked all along while the dump loads, with the size so far. It stops that by rejecting. */
    whileLoading?: (size: number) => Promise<unknown>;
    /** Runs once the dump is in the scratch database, with the size that has. */
    onLoaded?: (size: number) => Promise<unknown>;
    /**
     * Runs once the dump has proved good, just before the live rows are replaced, with the
     * attachments whose files the new rows expect.
     */
    beforeReplace?: (attachments: string[]) => Promise<unknown>;
  },
) {
  const scratchName = `throw_restore_${randomBytes(6).toString('hex')}`;
  const live = await connect(url, scratchName);
  let scratchUrl = withDatabase(url, scratchName);
  let sandboxed = false;
  let scratch: postgres.Sql | undefined;
  try {
    try {
      const [role] = await live<{ superuser: boolean; powerful: boolean }[]>`
        SELECT rolsuper AS superuser,
          rolcreaterole
            OR pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER')
            OR pg_has_role(current_user, 'pg_write_server_files', 'MEMBER')
            OR pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS powerful
        FROM pg_roles WHERE rolname = current_user`;
      // A plain role has no such powers to keep from the dump, and cannot make another. One
      // that reaches the host's files or programs without being a superuser cannot hand
      // the dump to a lesser role either, so it does not restore at all.
      if (role && !role.superuser && role.powerful) throw new BackupError(UNSAFE_ROLE);
      if (role?.superuser) {
        const password = randomBytes(24).toString('hex');
        await live.unsafe(`CREATE ROLE "${scratchName}" LOGIN PASSWORD '${password}'`);
        sandboxed = true;
        scratchUrl = withDatabase(url, scratchName, { user: scratchName, password });
      }
      await live.unsafe(
        `CREATE DATABASE "${scratchName}"${sandboxed ? ` OWNER "${scratchName}"` : ''}`,
      );
      // For the Postgres tools, which set none of these. One that is cut off would count as using it
      // for two hours.
      await live.unsafe(settings(LOST_CLIENT, `ALTER DATABASE "${scratchName}" SET`));
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw new BackupError(
        `Restoring needs a scratch database, which the database user could not create: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    // Held from here on, beside the one that has its name (`dropLeftScratch`).
    scratch = await connect(scratchUrl).catch((error: unknown) => {
      throw new BackupError(
        `Restoring needs a scratch database, which turned the server away: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    let loaded = 0;
    let measuring = false;
    const roomToLoad = () => {
      // Not waited for: the disk is looked at also when Postgres is slow to say, or cannot.
      if (!measuring) {
        measuring = true;
        databaseSize(live, scratchName)
          .then((bytes) => {
            loaded = bytes;
          })
          .catch(() => {})
          .finally(() => {
            measuring = false;
          });
      }
      return whileLoading!(loaded);
    };
    // Without a superuser to make a sandbox role, the dump is loaded as the live database's
    // owner, and SQL written to do harm can reach that database: it can end this transaction
    // itself. docs/backups.md says so.
    await run(
      'pg_restore',
      [
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        '--single-transaction',
        '--dbname',
        scratchName,
        dumpFile,
      ],
      scratchUrl,
      whileLoading && { allowed: roomToLoad },
    );

    // Either had nothing to do for a while. One that was cut off meanwhile starts anew, without the
    // settings.
    await applySettings(scratch);
    await migrate(drizzle(scratch), { migrationsFolder });
    const restored = await publicTables(scratch);
    await onLoaded?.(await databaseSize(scratch));

    const dataFile = join(workDir, 'data.sql');
    await run(
      'pg_dump',
      [
        '--data-only',
        '--schema=public',
        '--no-owner',
        '--no-privileges',
        ...WITHOUT_CREDENTIALS,
        '--file',
        dataFile,
      ],
      scratchUrl,
    );

    await applySettings(live);
    const matchingTables = async () => {
      const tables = await publicTables(live);
      if (tables.join() !== restored.join())
        throw new BackupError('The backup’s tables do not match this version of Throw.');
      return tables;
    };
    if (migrated) await matchingTables();
    await beforeReplace?.(await listedAttachments(scratchUrl));
    await applySettings(live);
    // The server's database is migrated already. A new server's (the CLI on a fresh host)
    // has no tables to restore into yet, and one that is behind is backed up as it is first.
    await migrate(drizzle(live), { migrationsFolder });
    const tables = await matchingTables();
    const clearFile = join(workDir, 'clear.sql');
    await writeFile(
      clearFile,
      tables.length > 0
        ? `${settings({ lock_timeout: LOCK_TIMEOUT_MS, ...LOST_CLIENT }, 'SET LOCAL')}TRUNCATE TABLE ${tables.join(', ')} CASCADE;\n`
        : '',
    );
    const resetFeedFile = join(workDir, 'reset-feed.sql');
    // Archived transaction IDs belong to the source cluster. Make the restored history
    // visible at the live restore transaction, and retire all pre-restore feed cursors.
    // Rank the archived events before re-stamping so they keep their relative order.
    await writeFile(
      resetFeedFile,
      `INSERT INTO public.change_feed_generation (id, generation) VALUES (true, gen_random_uuid())
ON CONFLICT (id) DO UPDATE SET generation = EXCLUDED.generation;
WITH ordered AS (
  SELECT id, source, row_number() OVER (ORDER BY txid, feed_order, id, source COLLATE "C") AS ordinal
  FROM (
    SELECT id, txid, feed_order, 'task'::text AS source FROM public.task_activity
    UNION ALL
    SELECT id, txid, feed_order, 'comment' FROM public.comment_activity
    UNION ALL
    SELECT id, txid, feed_order, 'structure' FROM public.structure_activity
  ) AS events
), tasks_restored AS (
  UPDATE public.task_activity AS a SET txid = pg_current_xact_id(), feed_order = ordered.ordinal
  FROM ordered WHERE ordered.source = 'task' AND a.id = ordered.id
), comments_restored AS (
  UPDATE public.comment_activity AS a SET txid = pg_current_xact_id(), feed_order = ordered.ordinal
  FROM ordered WHERE ordered.source = 'comment' AND a.id = ordered.id
)
UPDATE public.structure_activity AS a SET txid = pg_current_xact_id(), feed_order = ordered.ordinal
FROM ordered WHERE ordered.source = 'structure' AND a.id = ordered.id;
UPDATE public.comments SET txid = pg_current_xact_id();
`,
    );
    await run(
      'psql',
      [
        '--no-psqlrc',
        '--quiet',
        '--single-transaction',
        '--set',
        'ON_ERROR_STOP=1',
        '--file',
        clearFile,
        '--file',
        dataFile,
        '--file',
        resetFeedFile,
      ],
      url,
    ).catch((error: unknown) => {
      // psql's code for giving up on a script, whose one transaction then never commits. After a
      // lost connection, which has another code, nobody knows.
      throw error instanceof CommandError && error.code === 3
        ? new RolledBackError(error.message)
        : error;
    });
  } finally {
    if (scratch) await close(scratch);
    // Each after an answer, without which it could wait for good, for a proxy that has no Postgres.
    // The first try for one may only find out that the connection was cut off before.
    const drop = (what: string) =>
      applySettings(live)
        .catch(() => applySettings(live))
        .then(() =>
          live.unsafe(
            `DROP ${what} IF EXISTS "${scratchName}"${what === 'DATABASE' ? ' WITH (FORCE)' : ''}`,
          ),
        )
        .catch((error: unknown) =>
          console.error(`Could not drop ${what.toLowerCase()} ${scratchName}`, error),
        );
    await drop('DATABASE');
    if (sandboxed) await drop('ROLE');
    await close(live);
  }
}
