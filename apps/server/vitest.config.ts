import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each integration suite can hold 11 connections: the app's pool of 10 and its control
    // client. Five at once fit Postgres's default limit of 100 beside the running dev app and
    // Electric. The pool keeps its size, as some tests need several connections at a time.
    maxWorkers: Math.max(1, Math.min(5, availableParallelism() - 1)),
    // Hooks create, migrate and drop databases, and a drop waits for a checkpoint.
    hookTimeout: 60_000,
    env: {
      THROW_TEST_POSTGRES:
        process.env.THROW_DB_TESTS === '1' ? (process.env.DATABASE_URL ?? '') : '',
      // The stack's Electric, which follows that database.
      THROW_TEST_ELECTRIC:
        process.env.THROW_DB_TESTS === '1' ? (process.env.ELECTRIC_URL ?? '') : '',
      DATABASE_URL: 'postgres://throw:throw@localhost:5432/throw_test',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret',
      BETTER_AUTH_URL: 'http://localhost:3000',
      ELECTRIC_URL: 'http://localhost:3001',
    },
  },
});
