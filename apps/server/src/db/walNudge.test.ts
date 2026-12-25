import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nudgeWalAfterCommits, WAL_NUDGE_MS } from './walNudge';

/** A client whose transactions run their callback, and which records the queries sent outside one. */
function fakeClient(query: () => Promise<unknown> = async () => []) {
  const queries: string[] = [];
  const client = Object.assign(
    (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return query();
    },
    { begin: async (run: () => Promise<unknown>) => run() },
  ) as unknown as Sql;
  nudgeWalAfterCommits(client);
  return { client, queries };
}

describe('nudgeWalAfterCommits', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('checks once after a transaction, and returns what the transaction did', async () => {
    const { client, queries } = fakeClient();
    expect(await client.begin(async () => 42)).toBe(42);
    expect(queries).toEqual([]);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS);
    expect(queries).toEqual([expect.stringContaining('pg_logical_emit_message(true')]);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS * 10);
    expect(queries).toHaveLength(1);
  });

  it('is not put off by later transactions, and checks again after the last', async () => {
    const { client, queries } = fakeClient();
    await client.begin(async () => null);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS - 1);
    await client.begin(async () => null);
    await vi.advanceTimersByTimeAsync(1);
    expect(queries).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS);
    expect(queries).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS * 10);
    expect(queries).toHaveLength(2);
  });

  it('leaves a transaction that failed alone', async () => {
    const { client, queries } = fakeClient();
    await expect(
      client.begin(async () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS);
    expect(queries).toEqual([]);
  });

  it('says once that it cannot check, and keeps trying', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client, queries } = fakeClient(() => Promise.reject(new Error('permission denied')));
    for (let i = 0; i < 2; i++) {
      await client.begin(async () => null);
      await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS);
    }
    expect(queries).toHaveLength(2);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the connection has closed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const closed = Object.assign(new Error('write CONNECTION_ENDED'), { code: 'CONNECTION_ENDED' });
    const { client } = fakeClient(() => Promise.reject(closed));
    await client.begin(async () => null);
    await vi.advanceTimersByTimeAsync(WAL_NUDGE_MS);
    expect(log).not.toHaveBeenCalled();
  });
});
