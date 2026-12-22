import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SQLiteDriver } from '@tanstack/db-sqlite-persistence-core';

/** Rethrows node's SQLite errors in the test's realm, where the adapter recognizes them. */
function inRealm<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new Error(String(error));
  }
}

/**
 * A persistence driver over an in-memory node SQLite database, recording each statement it
 * runs as the device's driver would send it over the bridge.
 */
export function sqliteDriver() {
  const sqlite = new DatabaseSync(':memory:');
  const statements: string[] = [];
  const driver: SQLiteDriver = {
    exec: async (sql) => inRealm(() => void sqlite.exec(sql)),
    query: async <T>(sql: string, params: ReadonlyArray<unknown> = []) => {
      statements.push(sql);
      return inRealm(() => sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[]);
    },
    run: async (sql, params = []) => {
      statements.push(sql);
      inRealm(() => sqlite.prepare(sql).run(...(params as SQLInputValue[])));
    },
    transaction: async (fn) => {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(driver);
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { sqlite, driver, statements };
}
