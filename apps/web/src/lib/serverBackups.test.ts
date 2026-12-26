import { act, renderHook } from '@testing-library/react';
import {
  API_PROTOCOL_HEADER,
  DEFAULT_BACKUP_SCHEDULE,
  SUPPORTED_API_PROTOCOLS,
} from '@throw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkCompatibility } from './compatibility';
import { useServerBackups } from './serverBackups';

const overview = {
  backups: [],
  destination: { freeBytes: 1, sameDiskAsData: true, persistent: true },
  schedule: DEFAULT_BACKUP_SCHEDULE,
  running: null,
  lastBackup: null,
  lastRestore: null,
};
const denied = vi.fn();
let server: 'up' | 'restoring' | 'unreachable' | 'proxy';

beforeEach(() => {
  server = 'up';
  // React's `act` waits with the others.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      if (server === 'unreachable') throw new TypeError('Failed to fetch');
      // During a restore the server answers this to everything, the compatibility check included.
      if (server === 'restoring')
        return Response.json(
          { error: 'The server is restoring a backup.' },
          { status: 503, headers: { [API_PROTOCOL_HEADER]: '1' } },
        );
      if (server === 'proxy') return new Response('Service Unavailable', { status: 503 });
      return Response.json(
        String(input).endsWith('/api/compatibility') ? SUPPORTED_API_PROTOCOLS : overview,
      );
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it('waits for a restore that outlasts the compatibility check, and a dropped connection', async () => {
  await checkCompatibility(true);
  const { result } = renderHook(() => useServerBackups(denied));
  await pass(0);
  expect(result.current.state.status).toBe('ready');

  server = 'restoring';
  act(() => result.current.expectRestore());
  expect(result.current.state.status).toBe('restoring');
  // The check is asked again after a minute.
  await pass(90_000);
  expect(result.current.state.status).toBe('restoring');
  server = 'unreachable';
  await pass(10_000);
  expect(result.current.state.status).toBe('restoring');

  server = 'up';
  await pass(5_000);
  expect(result.current.state.status).toBe('ready');
  // Done: it stops asking.
  const asked = vi.mocked(fetch).mock.calls.length;
  await pass(60_000);
  expect(fetch).toHaveBeenCalledTimes(asked);
});

let ahead = 0;

/** Opens the page later than every other test did, so no compatibility check still counts. */
async function open() {
  ahead += 600_000;
  vi.setSystemTime(Date.now() + ahead);
  const { result } = renderHook(() => useServerBackups(denied));
  await pass(0);
  return result;
}

it('waits for a restore that was under way when the page was opened', async () => {
  server = 'restoring';
  const result = await open();
  expect(result.current.state.status).toBe('restoring');
  server = 'up';
  await pass(5_000);
  expect(result.current.state.status).toBe('ready');
});

it.each(['unreachable', 'proxy'] as const)(
  'does not take a server that is %s for one that is restoring',
  async (state) => {
    server = state;
    expect((await open()).current.state.status).toBe('unavailable');
  },
);
