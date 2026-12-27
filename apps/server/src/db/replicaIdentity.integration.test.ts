import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SHAPES } from '../routes/shapes';
import { connect } from './connect';
import { migrationsFolder } from './migrations';
import { setReplicaIdentities, syncedTables } from './replicaIdentity';

const base = process.env.THROW_TEST_POSTGRES;
const electric = process.env.THROW_TEST_ELECTRIC;
const id = randomUUID().replaceAll('-', '');

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!base)('replica identities against Postgres', () => {
  const name = `throw_replica_identity_${id}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;

  const identity = async (table: string) =>
    (await sql`SELECT relreplident FROM pg_class WHERE oid = to_regclass(${table})`)[0]
      ?.relreplident;

  beforeAll(async () => {
    control = postgres(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    const url = new URL(base!);
    url.pathname = name;
    // As the server's own client, which knows only some arrays.
    sql = connect(url.href, { max: 3, onnotice: () => {} });
    await migrate(drizzle(sql), { migrationsFolder });
  });

  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
  });

  it('covers every table that a shape reads, by the account of Postgres itself', async () => {
    await setReplicaIdentities(sql);
    const read = new Set<string>();
    for (const [index, { table, columns, where }] of Object.values(SHAPES).entries()) {
      const view = `shape_${index}`;
      await sql.unsafe(
        `CREATE VIEW ${view} AS SELECT ${columns.join(', ')} FROM ${table}
         WHERE ${where.replaceAll('$1', "'nobody'")}`,
      );
      const used = await sql`
        SELECT table_name FROM information_schema.view_table_usage WHERE view_name = ${view}`;
      for (const row of used) read.add(row.table_name);
      await sql.unsafe(`DROP VIEW ${view}`);
    }
    expect(read).toContain('workspace_members');
    expect(syncedTables()).toEqual([...read].sort());
    for (const table of read) expect(await identity(table), table).toBe('f');
  });

  it('gives up on a table in use and still sets the others', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sql`CREATE TABLE in_use (id int)`;
    await sql`CREATE TABLE unused (id int)`;
    await sql.begin(async (tx) => {
      await tx`SELECT * FROM in_use`;
      await setReplicaIdentities(sql, ['in_use', 'not_there', 'unused']);
    });
    expect(await identity('in_use')).toBe('d');
    expect(await identity('unused')).toBe('f');
    expect(log).toHaveBeenCalledOnce();
    await setReplicaIdentities(sql, ['in_use']);
    expect(await identity('in_use')).toBe('f');
  });

  it('does not keep the server from starting when Postgres fails it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const closed = postgres(base!, { max: 1 });
    await closed.end();
    await setReplicaIdentities(closed);
    expect(log).toHaveBeenCalledOnce();
  });
});

// Electric follows the stack's own database, so this uses a schema of its own there.
describe.skipIf(!base || !electric)('the first shape on a table against Electric', () => {
  const schema = `replica_identity_${id}`;
  const table = `${schema}.things`;
  let sql: postgres.Sql;

  beforeAll(async () => {
    // Electric may have only just started. The test asks it once: a second try within its
    // transaction could hide that the first one had to wait.
    await vi.waitFor(
      async () => {
        const health = await fetch(new URL('/v1/health', electric), {
          signal: AbortSignal.timeout(2000),
        });
        expect(health.status, await health.text()).toBe(200);
      },
      { timeout: 30_000, interval: 250 },
    );
    sql = postgres(base!, { max: 3, onnotice: () => {} });
    await sql`CREATE SCHEMA ${sql(schema)}`;
    await sql`CREATE TABLE ${sql(table)} (id int PRIMARY KEY, value int)`;
    await sql`INSERT INTO ${sql(table)} VALUES (1, 0)`;
  });

  afterAll(async () => {
    await sql?.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sql?.end();
  });

  it('is set up while a transaction is between reading the table and writing it', async () => {
    await setReplicaIdentities(sql, [table]);
    const url = new URL('/v1/shape', electric);
    url.searchParams.set('offset', '-1');
    url.searchParams.set('table', table);
    if (process.env.ELECTRIC_SECRET) url.searchParams.set('secret', process.env.ELECTRIC_SECRET);
    await sql.begin(async (tx) => {
      await tx`SELECT * FROM ${tx(table)} WHERE id = 1 FOR UPDATE`;
      // Electric would wait here for this transaction to end if it had to alter the table.
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      expect(response.status, await response.text()).toBe(200);
      await tx`UPDATE ${tx(table)} SET value = 1 WHERE id = 1`;
    });
    expect(await sql`SELECT value FROM ${sql(table)}`).toEqual([{ value: 1 }]);
  }, 30_000);
});
