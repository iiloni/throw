import { beforeEach, expect, it, vi } from 'vitest';
import { updateSyncStatus } from './syncStatus';
import { createTypingHeartbeat, TYPING_HEARTBEAT_MS } from './typingHeartbeat';

const session = vi.hoisted(() => ({ token: 'token' as string | null }));
vi.mock('./auth', () => ({ getAuthToken: () => session.token }));
vi.mock('./api', () => ({ api: { taskTyping: vi.fn() } }));

let clock = 0;
const now = () => clock;

beforeEach(() => {
  clock = 1_000_000;
  session.token = 'token';
  updateSyncStatus({ offline: false, signedOut: false, incompatibility: null });
});

it('sends on the first edit, then at most once per interval while typing goes on', () => {
  const send = vi.fn(() => Promise.resolve());
  const heartbeat = createTypingHeartbeat('task', { send, now });
  heartbeat.typed();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('task');
  for (let i = 0; i < 9; i++) {
    clock += 1_000;
    heartbeat.typed();
  }
  expect(send).toHaveBeenCalledTimes(1);
  clock += 1_000;
  heartbeat.typed();
  expect(send).toHaveBeenCalledTimes(2);
  expect(TYPING_HEARTBEAT_MS).toBe(10_000);
});

it('sends nothing during a pause or after the editor goes, as it has no timer', () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(() => Promise.resolve());
    const heartbeat = createTypingHeartbeat('task', { send, now });
    heartbeat.typed();
    clock += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('stays silent while signed out or waiting for an update, and tries again after', () => {
  const send = vi.fn(() => Promise.resolve());
  const heartbeat = createTypingHeartbeat('task', { send, now });
  updateSyncStatus({ signedOut: true });
  heartbeat.typed();
  updateSyncStatus({ signedOut: false, incompatibility: 'server-too-old' });
  heartbeat.typed();
  updateSyncStatus({ incompatibility: null });
  session.token = null;
  heartbeat.typed();
  expect(send).not.toHaveBeenCalled();
  session.token = 'token';
  heartbeat.typed();
  expect(send).toHaveBeenCalledTimes(1);
});

it('still sends while the sync status says offline, which can outlast a server error', () => {
  const send = vi.fn(() => Promise.resolve());
  updateSyncStatus({ offline: true });
  createTypingHeartbeat('task', { send, now }).typed();
  expect(send).toHaveBeenCalledTimes(1);
});

it('swallows a 404 from an older server, an offline network error and a throwing sender', async () => {
  const rejection = vi.fn();
  window.addEventListener('unhandledrejection', rejection);
  try {
    for (const send of [
      vi.fn(() => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))),
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
      vi.fn(() => {
        throw new Error('sync');
      }),
    ]) {
      const heartbeat = createTypingHeartbeat('task', { send, now });
      expect(() => heartbeat.typed()).not.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejection).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('unhandledrejection', rejection);
  }
});
