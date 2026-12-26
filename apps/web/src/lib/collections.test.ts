import { renderHook } from '@testing-library/react';
import type { Workspace } from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real collections, signed out: no database, so nothing waits for local rows.
const live = vi.hoisted(() => ({ rows: [] as unknown[], isLoading: false }));
vi.mock('@tanstack/react-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-db')>()),
  useLiveQuery: () => ({ data: live.rows, isLoading: live.isLoading }),
}));
// Shapes stay unanswered: these tests read no server.
vi.mock('./shapeFetch', () => {
  const pending = () => new Promise<Response>(() => {});
  return {
    shapeFetch: pending,
    attachmentsShapeFetch: pending,
    commentReactionsShapeFetch: pending,
    commentReadsShapeFetch: pending,
    githubLinksShapeFetch: pending,
    githubReleasesShapeFetch: pending,
    linkPreviewsShapeFetch: pending,
    notificationsShapeFetch: pending,
    projectIconsShapeFetch: pending,
    remindersShapeFetch: pending,
  };
});
vi.mock('./auth', () => ({
  getAuthToken: () => null,
  removedKey: (id: string) => `removed-${id}`,
  resolveSignedInUser: async () => null,
}));

const { activityCollection, commentsCollection, projectIconsCollection, useWorkspaces } =
  await import('./collections');
const { startupPhases } = await import('./startupPhases');

const workspace = (id: string) => ({ id, name: id }) as Workspace;

beforeEach(() => {
  live.rows = [];
  live.isLoading = false;
});

describe('useWorkspaces', () => {
  it('keeps the workspaces through a must-refetch that empties them a moment', () => {
    live.rows = [workspace('home'), workspace('work')];
    const { result, rerender } = renderHook(() => useWorkspaces());
    expect(result.current.workspaces.map((row) => row.id)).toEqual(['home', 'work']);
    // Electric's 409 truncates the collection before the fresh snapshot arrives.
    live.rows = [];
    rerender();
    expect(result.current.workspaces.map((row) => row.id)).toEqual(['home', 'work']);
    live.rows = [workspace('home')];
    rerender();
    expect(result.current.workspaces.map((row) => row.id)).toEqual(['home']);
  });
});

describe('startup without a database', () => {
  it('lets Electric start at once and starts the background collections', async () => {
    await expect(startupPhases.waitForRemoteSync()).resolves.toBeUndefined();
    for (const collection of [projectIconsCollection, activityCollection, commentsCollection])
      expect(collection.status).not.toBe('idle');
  });
});

it('has waiting streams try again when the device has a connection', async () => {
  const { retryingShape } = await import('./shapeRetry');
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  try {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    const controller = new AbortController();
    const stopped = expect(
      retryingShape(fetcher)('https://throw.example/api/shapes/tasks', {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(8000);
    fetcher.mockClear();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(10);
    expect(fetcher).toHaveBeenCalledTimes(1);
    controller.abort();
    await stopped;
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
