import { act, renderHook, waitFor } from '@testing-library/react';
import type { WebhookQueued, WebhookQuietMode } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
  read: vi.fn<(workspaceId: string) => Promise<WebhookQuietMode>>(),
  set: vi.fn<(body: { workspaceId: string; quiet: boolean }) => Promise<WebhookQuietMode>>(),
  queued: vi.fn<(workspaceId: string) => Promise<WebhookQueued>>(),
}));
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: {
    webhookQuietMode: server.read,
    setWebhookQuietMode: server.set,
    webhookQueued: server.queued,
  },
}));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { ApiError } from './api';
import { updateSyncStatus } from './syncStatus';
import {
  refreshWebhookQuietMode,
  resetWebhookQuietMode,
  useQuietModeQueue,
  useWebhookQuietMode,
} from './webhookQuietMode';

const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const mode = (quiet: boolean, enabledWebhooks = 1): WebhookQuietMode => ({
  workspaceId,
  quiet,
  since: quiet ? '2026-12-04T10:00:00.000Z' : null,
  enabledWebhooks,
});

beforeEach(() => {
  resetWebhookQuietMode();
  server.read.mockReset();
  server.set.mockReset();
  server.queued.mockReset();
  toast.error.mockReset();
});
afterEach(() => updateSyncStatus({ offline: false, signedOut: false }));

async function shown(state: WebhookQuietMode | Error) {
  if (state instanceof Error) server.read.mockRejectedValue(state);
  else server.read.mockResolvedValue(state);
  const hook = renderHook(() => useWebhookQuietMode(workspaceId));
  await waitFor(() => expect(server.read).toHaveBeenCalled());
  await act(async () => {});
  return hook;
}

describe('useWebhookQuietMode', () => {
  it('offers the toggle only while a webhook is on', async () => {
    expect((await shown(mode(false, 1))).result.current).toMatchObject({ quiet: false });
    resetWebhookQuietMode();
    expect((await shown(mode(false, 0))).result.current).toBeNull();
  });

  it('keeps offering quiet mode left on after the last webhook is turned off, so it can end', async () => {
    expect((await shown(mode(true, 0))).result.current).toMatchObject({ quiet: true });
  });

  it('hides it from an older server, and offline while it is off', async () => {
    expect((await shown(new ApiError(404, 'Not found'))).result.current).toBeNull();
    resetWebhookQuietMode();
    const { result } = await shown(mode(false));
    act(() => updateSyncStatus({ offline: true }));
    expect(result.current).toBeNull();
    act(() => updateSyncStatus({ offline: false }));
    expect(result.current).toMatchObject({ quiet: false, usable: true });
  });

  it('keeps quiet mode shown offline as a reminder, without letting it change', async () => {
    const { result } = await shown(mode(true));
    act(() => updateSyncStatus({ offline: true }));
    expect(result.current).toMatchObject({ quiet: true, usable: false });
    act(() => result.current!.toggle());
    expect(server.set).not.toHaveBeenCalled();
  });

  it('never lets a read sent before a toggle replace what the toggle set', async () => {
    const { result } = await shown(mode(false));
    let stale: (value: WebhookQuietMode) => void = () => {};
    server.read.mockReturnValueOnce(new Promise((resolve) => (stale = resolve)));
    act(() => refreshWebhookQuietMode(workspaceId));
    server.set.mockResolvedValue(mode(true));
    await act(async () => result.current!.toggle());
    expect(result.current).toMatchObject({ quiet: true, saving: false });
    server.read.mockResolvedValue(mode(true));
    await act(async () => stale(mode(false)));
    expect(result.current).toMatchObject({ quiet: true });
  });

  it('never lets a read sent while a toggle saves replace its answer', async () => {
    const { result } = await shown(mode(false));
    let answer: (value: WebhookQuietMode) => void = () => {};
    server.set.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    act(() => result.current!.toggle());
    // Read by the server before the write landed, answered after it.
    let stale: (value: WebhookQuietMode) => void = () => {};
    server.read.mockReturnValueOnce(new Promise((resolve) => (stale = resolve)));
    act(() => refreshWebhookQuietMode(workspaceId));
    await act(async () => answer(mode(true)));
    const calls = server.read.mock.calls.length;
    server.read.mockResolvedValue(mode(true));
    await act(async () => stale(mode(false)));
    expect(result.current).toMatchObject({ quiet: true, saving: false });
    // It asks again once that read is back, for whatever it was sent for.
    await waitFor(() => expect(server.read.mock.calls.length).toBe(calls + 1));
    expect(result.current).toMatchObject({ quiet: true });
  });

  it('asks once more when asked while a read is on its way', async () => {
    const { result } = await shown(mode(false, 1));
    let first: (value: WebhookQuietMode) => void = () => {};
    server.read.mockReturnValueOnce(new Promise((resolve) => (first = resolve)));
    server.read.mockResolvedValue(mode(false, 0));
    act(() => refreshWebhookQuietMode(workspaceId));
    const calls = server.read.mock.calls.length;
    // A webhook turned off while that read was out: its answer may predate the change.
    act(() => refreshWebhookQuietMode(workspaceId));
    await act(async () => first(mode(false, 1)));
    await waitFor(() => expect(server.read.mock.calls.length).toBe(calls + 1));
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('turns quiet mode on at once and keeps what the server answers', async () => {
    const { result } = await shown(mode(false));
    let answer: (value: WebhookQuietMode) => void = () => {};
    server.set.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    act(() => result.current!.toggle());
    expect(server.set).toHaveBeenCalledWith({ workspaceId, quiet: true });
    expect(result.current).toMatchObject({ quiet: true, saving: true });
    // A second press while one is on its way does nothing.
    act(() => result.current!.toggle());
    expect(server.set).toHaveBeenCalledOnce();
    await act(async () => answer(mode(true)));
    expect(result.current).toMatchObject({ quiet: true, saving: false });
  });

  it('goes back and says so when the server does not take it', async () => {
    const { result } = await shown(mode(true));
    server.set.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => result.current!.toggle());
    expect(result.current).toMatchObject({ quiet: true, saving: false });
    expect(toast.error).toHaveBeenCalledWith(
      'Quiet mode could not be turned off. Webhooks stay paused.',
    );
  });

  it('shows what the server has after a toggle whose answer was lost', async () => {
    const { result } = await shown(mode(false));
    // The server took it, but the answer never arrived.
    server.set.mockRejectedValue(new TypeError('Failed to fetch'));
    server.read.mockResolvedValue(mode(true));
    await act(async () => result.current!.toggle());
    await waitFor(() => expect(result.current).toMatchObject({ quiet: true, saving: false }));
  });

  it('asks again when webhooks change', async () => {
    const { result } = await shown(mode(false, 1));
    server.read.mockResolvedValue(mode(false, 0));
    await act(async () => refreshWebhookQuietMode());
    expect(result.current).toBeNull();
  });
});

const queued = (deliveries: number): WebhookQueued => ({
  workspaceId,
  quiet: true,
  deliveries,
  webhooks: [],
});

describe('useQuietModeQueue', () => {
  it('reads what is queued each time it opens online, and only then', async () => {
    server.queued.mockResolvedValue(queued(2));
    const { result, rerender } = renderHook(({ open }) => useQuietModeQueue(workspaceId, open), {
      initialProps: { open: false },
    });
    expect(server.queued).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ queued: null, loading: false, offline: false });
    rerender({ open: true });
    expect(result.current.loading).toBe(true);
    await waitFor(() =>
      expect(result.current).toMatchObject({ queued: queued(2), loading: false }),
    );
    rerender({ open: false });
    server.queued.mockResolvedValue(queued(3));
    rerender({ open: true });
    // The last answer stays shown while the next is on its way.
    expect(result.current).toMatchObject({ queued: queued(2), loading: true });
    await waitFor(() => expect(result.current.queued).toEqual(queued(3)));
    expect(server.queued).toHaveBeenCalledTimes(2);
  });

  it('keeps what it last saw offline, and reads again on reconnecting while open', async () => {
    server.queued.mockResolvedValue(queued(1));
    const { result } = renderHook(() => useQuietModeQueue(workspaceId, true));
    await waitFor(() => expect(result.current.queued).toEqual(queued(1)));
    act(() => updateSyncStatus({ offline: true }));
    expect(result.current).toMatchObject({ queued: queued(1), offline: true });
    server.queued.mockResolvedValue(queued(0));
    act(() => updateSyncStatus({ offline: false }));
    await waitFor(() => expect(result.current.queued).toEqual(queued(0)));
    expect(server.queued).toHaveBeenCalledTimes(2);
  });

  it('never lets an older read replace a newer one', async () => {
    let slow: (value: WebhookQueued) => void = () => {};
    server.queued.mockReturnValueOnce(new Promise((resolve) => (slow = resolve)));
    const { result, rerender } = renderHook(({ open }) => useQuietModeQueue(workspaceId, open), {
      initialProps: { open: true },
    });
    rerender({ open: false });
    server.queued.mockResolvedValue(queued(5));
    rerender({ open: true });
    await waitFor(() => expect(result.current.queued).toEqual(queued(5)));
    await act(async () => slow(queued(1)));
    expect(result.current.queued).toEqual(queued(5));
  });

  it('says when the server has no preview, and keeps the last answer when a read fails', async () => {
    server.queued.mockRejectedValue(new ApiError(404, 'Not found'));
    const first = renderHook(() => useQuietModeQueue(workspaceId, true));
    await waitFor(() => expect(first.result.current.unsupported).toBe(true));
    // A server upgraded since answers the next look, which drops the fallback.
    server.queued.mockResolvedValueOnce(queued(1));
    first.rerender();
    first.unmount();
    const again = renderHook(() => useQuietModeQueue(workspaceId, true));
    await waitFor(() =>
      expect(again.result.current).toMatchObject({ unsupported: false, queued: queued(1) }),
    );
    again.unmount();
    resetWebhookQuietMode();

    server.queued.mockResolvedValueOnce(queued(2));
    const { result, rerender } = renderHook(({ open }) => useQuietModeQueue(workspaceId, open), {
      initialProps: { open: true },
    });
    await waitFor(() => expect(result.current.queued).toEqual(queued(2)));
    server.queued.mockRejectedValue(new TypeError('Failed to fetch'));
    rerender({ open: false });
    rerender({ open: true });
    await waitFor(() => expect(result.current).toMatchObject({ failed: true, loading: false }));
    expect(result.current.queued).toEqual(queued(2));
  });

  it('forgets the queue once quiet mode is toggled', async () => {
    const { result } = await shown(mode(true));
    server.queued.mockResolvedValue(queued(4));
    const queue = renderHook(() => useQuietModeQueue(workspaceId, true));
    await waitFor(() => expect(queue.result.current.queued).toEqual(queued(4)));
    queue.unmount();
    server.set.mockResolvedValue(mode(false));
    await act(async () => result.current!.toggle());
    const after = renderHook(() => useQuietModeQueue(workspaceId, false));
    expect(after.result.current.queued).toBeNull();
  });
});
