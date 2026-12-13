import { renderHook, waitFor } from '@testing-library/react';
import type { NotificationSettingsResponse } from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  user: 'user-1' as string | null,
  supported: true,
  notificationSettings: vi.fn(),
  updateNotificationSettings: vi.fn(),
  muteProjectNotifications: vi.fn(),
  checkCompatibility: vi.fn(),
}));
vi.mock('./api', () => ({
  api: {
    notificationSettings: fake.notificationSettings,
    updateNotificationSettings: fake.updateNotificationSettings,
    muteProjectNotifications: fake.muteProjectNotifications,
  },
}));
vi.mock('./auth', () => ({
  getSignedInUser: () => (fake.user ? { id: fake.user } : null),
}));
vi.mock('./compatibility', () => ({
  checkCompatibility: fake.checkCompatibility,
  notificationsSupported: () => fake.supported,
  useNotificationsSupport: () => fake.supported,
}));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));

const P1 = '0199a0a0-0000-7000-8000-000000000201';
const P2 = '0199a0a0-0000-7000-8000-000000000202';

const server = (changes: Partial<NotificationSettingsResponse> = {}) => ({
  mentionsAndReplies: true,
  comments: true,
  statusChanges: true,
  newTasks: false,
  pushMode: 'off' as const,
  markCommentsReadOnNotificationRead: false,
  mutedProjectIds: [],
  ...changes,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const load = () => import('./notificationSettings');

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  fake.user = 'user-1';
  fake.supported = true;
  fake.notificationSettings.mockReset().mockResolvedValue(server());
  fake.updateNotificationSettings
    .mockReset()
    .mockImplementation(async (patch: object) => server(patch));
  fake.muteProjectNotifications
    .mockReset()
    .mockImplementation(async (projectId: string, muted: boolean) =>
      server({ mutedProjectIds: muted ? [projectId] : [] }),
    );
  fake.checkCompatibility.mockReset().mockResolvedValue(undefined);
});

describe('notification settings', () => {
  it('start from the server’s defaults: everything but new tasks, comments kept apart', async () => {
    const { currentNotificationSettings } = await load();
    expect(currentNotificationSettings()).toEqual(server());
  });

  it('cache the server’s answer per server and account', async () => {
    fake.notificationSettings.mockResolvedValue(server({ comments: false, mutedProjectIds: [P1] }));
    const { currentNotificationSettings, notificationSettingsKey, refreshNotificationSettings } =
      await load();
    await refreshNotificationSettings();
    expect(currentNotificationSettings()).toMatchObject({ comments: false, mutedProjectIds: [P1] });
    expect(JSON.parse(localStorage.getItem(notificationSettingsKey('user-1')!)!)).toMatchObject({
      comments: false,
    });
    expect(notificationSettingsKey('user-1')).toBe(
      'throw-notification-settings:https://throw.example:user-1',
    );
    // Another account on the device sees only its own.
    fake.user = 'user-2';
    expect(currentNotificationSettings()).toEqual(server());
    fake.user = 'user-1';
    expect(currentNotificationSettings()).toMatchObject({ comments: false });
  });

  it('read the cached copy offline, after a reload', async () => {
    localStorage.setItem(
      'throw-notification-settings:https://throw.example:user-1',
      JSON.stringify(server({ newTasks: true })),
    );
    fake.notificationSettings.mockRejectedValue(new TypeError('Failed to fetch'));
    const { currentNotificationSettings, refreshNotificationSettings } = await load();
    await refreshNotificationSettings();
    expect(currentNotificationSettings().newTasks).toBe(true);
  });

  it('ask an older server nothing', async () => {
    fake.supported = false;
    const { refreshNotificationSettings, useNotificationSettings } = await load();
    await refreshNotificationSettings();
    const { result } = renderHook(() => useNotificationSettings());
    expect(result.current).toEqual(server());
    expect(fake.notificationSettings).not.toHaveBeenCalled();
  });

  it('show a change at once and keep the server’s answer', async () => {
    const { updateNotificationSettings, currentNotificationSettings } = await load();
    const sent = updateNotificationSettings({ newTasks: true });
    expect(currentNotificationSettings().newTasks).toBe(true);
    await sent;
    expect(fake.updateNotificationSettings).toHaveBeenCalledWith({ newTasks: true });
    expect(currentNotificationSettings().newTasks).toBe(true);
  });

  it('put a refused change back, keeping one made since', async () => {
    const first = deferred<NotificationSettingsResponse>();
    fake.updateNotificationSettings
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => server({ comments: false }));
    const { currentNotificationSettings, updateNotificationSettings } = await load();
    const refused = updateNotificationSettings({ newTasks: true });
    const kept = updateNotificationSettings({ comments: false });
    expect(currentNotificationSettings()).toMatchObject({ newTasks: true, comments: false });
    first.reject(new Error('Server unreachable'));
    await expect(refused).rejects.toThrow('Server unreachable');
    expect(currentNotificationSettings()).toMatchObject({ newTasks: false, comments: false });
    await kept;
    expect(currentNotificationSettings()).toMatchObject({ newTasks: false, comments: false });
  });

  it('keep what the server has when two changes to one switch are both refused', async () => {
    const first = deferred<NotificationSettingsResponse>();
    const second = deferred<NotificationSettingsResponse>();
    fake.updateNotificationSettings
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const { currentNotificationSettings, updateNotificationSettings } = await load();
    const on = updateNotificationSettings({ markCommentsReadOnNotificationRead: true });
    const off = updateNotificationSettings({ markCommentsReadOnNotificationRead: false });
    first.reject(new Error('Server unreachable'));
    await expect(on).rejects.toThrow();
    expect(currentNotificationSettings().markCommentsReadOnNotificationRead).toBe(false);
    await vi.waitFor(() => expect(fake.updateNotificationSettings).toHaveBeenCalledTimes(2));
    second.reject(new Error('Server unreachable'));
    await expect(off).rejects.toThrow();
    expect(currentNotificationSettings().markCommentsReadOnNotificationRead).toBe(false);
  });

  it('keep the server’s answer under a change still waiting, and drop a refused one', async () => {
    const second = deferred<NotificationSettingsResponse>();
    fake.updateNotificationSettings
      .mockImplementationOnce(async () => server({ newTasks: true }))
      .mockImplementationOnce(() => second.promise);
    const { currentNotificationSettings, updateNotificationSettings } = await load();
    const one = updateNotificationSettings({ newTasks: true });
    const two = updateNotificationSettings({ comments: false });
    await one;
    expect(currentNotificationSettings()).toMatchObject({ newTasks: true, comments: false });
    second.reject(new Error('Server unreachable'));
    await expect(two).rejects.toThrow();
    expect(currentNotificationSettings()).toMatchObject({ newTasks: true, comments: true });
  });

  it('refresh at launch and whenever the app comes back into view', async () => {
    const { watchNotificationSettings } = await load();
    const stop = watchNotificationSettings();
    await vi.waitFor(() => expect(fake.notificationSettings).toHaveBeenCalledTimes(1));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(fake.notificationSettings).toHaveBeenCalledTimes(2));
    stop();
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(fake.notificationSettings).toHaveBeenCalledTimes(2);
  });

  it('send changes one after another and apply only the last answer', async () => {
    const first = deferred<NotificationSettingsResponse>();
    fake.updateNotificationSettings.mockImplementationOnce(() => first.promise);
    fake.updateNotificationSettings.mockImplementationOnce(async () =>
      server({ newTasks: true, comments: false }),
    );
    const { currentNotificationSettings, updateNotificationSettings } = await load();
    const one = updateNotificationSettings({ newTasks: true });
    const two = updateNotificationSettings({ comments: false });
    await Promise.resolve();
    expect(fake.updateNotificationSettings).toHaveBeenCalledTimes(1);
    // The first answer predates the second change, so it must not undo it.
    first.resolve(server({ newTasks: true }));
    await one;
    expect(currentNotificationSettings().comments).toBe(false);
    await two;
    expect(fake.updateNotificationSettings).toHaveBeenCalledTimes(2);
    expect(currentNotificationSettings()).toMatchObject({ newTasks: true, comments: false });
  });

  it('do not let an answer fetched before a change replace it', async () => {
    const fetched = deferred<NotificationSettingsResponse>();
    fake.notificationSettings.mockImplementationOnce(() => fetched.promise);
    const { currentNotificationSettings, refreshNotificationSettings, updateNotificationSettings } =
      await load();
    const refreshing = refreshNotificationSettings();
    await vi.waitFor(() => expect(fake.notificationSettings).toHaveBeenCalled());
    await updateNotificationSettings({ statusChanges: false });
    fetched.resolve(server());
    await refreshing;
    expect(currentNotificationSettings().statusChanges).toBe(false);
  });

  it('mute and unmute projects', async () => {
    const { currentNotificationSettings, setProjectMuted } = await load();
    const muting = setProjectMuted(P2, true);
    expect(currentNotificationSettings().mutedProjectIds).toEqual([P2]);
    await muting;
    expect(fake.muteProjectNotifications).toHaveBeenCalledWith(P2, true);
    await setProjectMuted(P2, false);
    expect(fake.muteProjectNotifications).toHaveBeenLastCalledWith(P2, false);
    expect(currentNotificationSettings().mutedProjectIds).toEqual([]);
  });

  it('unmute a project again when muting it is refused', async () => {
    fake.muteProjectNotifications.mockRejectedValueOnce(new Error('Project not found'));
    const { currentNotificationSettings, setProjectMuted } = await load();
    await expect(setProjectMuted(P1, true)).rejects.toThrow('Project not found');
    expect(currentNotificationSettings().mutedProjectIds).toEqual([]);
  });

  it('fetch again when a page showing them opens', async () => {
    fake.notificationSettings.mockResolvedValue(server({ statusChanges: false }));
    const { useNotificationSettings } = await load();
    const { result } = renderHook(() => useNotificationSettings());
    await waitFor(() => expect(result.current.statusChanges).toBe(false));
    expect(fake.notificationSettings).toHaveBeenCalledTimes(1);
  });
});
