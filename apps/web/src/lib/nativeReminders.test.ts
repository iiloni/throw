import type { ReminderAlarm } from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const taskId = '0198f3a0-0000-7000-8000-000000000001';
const alarm: ReminderAlarm = {
  taskId,
  title: 'Call the venue',
  body: '',
  times: ['2090-05-01T09:00'],
  timeZone: null,
  snoozedUntil: null,
};
const bridge = vi.hoisted(() => ({
  status: vi.fn(),
  sync: vi.fn(async () => {}),
  pendingSnoozes: vi.fn(),
  acknowledge: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
  addListener: vi.fn(),
}));
const app = vi.hoisted(() => ({
  platform: vi.fn(() => 'android'),
  watch: vi.fn(),
  resume: vi.fn(),
  pending: vi.fn((): string[] => []),
  writes: vi.fn(),
  lengthChanged: vi.fn(),
  snooze: vi.fn(),
  row: vi.fn(),
  hour12: vi.fn(),
  remove: vi.fn(),
  token: vi.fn((): string | null => 'session'),
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: app.platform, isPluginAvailable: () => true },
  registerPlugin: () => bridge,
}));
vi.mock('@capacitor/app', () => ({ App: { addListener: app.resume } }));
vi.mock('./auth', () => ({ getSignedInUser: () => ({ id: 'alice' }), getAuthToken: app.token }));
vi.mock('./clock', () => ({ setSystemHour12: app.hour12 }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./snooze', () => ({ snoozeMinutes: () => 15, onSnoozeChange: app.lengthChanged }));
vi.mock('./syncStatus', () => ({
  getPendingWriteIds: app.pending,
  subscribeToSyncStatus: app.writes,
}));
vi.mock('./collections', () => ({
  remindersCollection: { get: app.row },
  watchReminderAlarms: app.watch,
}));
vi.mock('./reminders', () => ({ snoozeReminder: app.snooze }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  app.platform.mockReturnValue('android');
  app.pending.mockReturnValue([]);
  bridge.status.mockResolvedValue({ enabled: true, permission: 'granted', hour24: true });
  bridge.pendingSnoozes.mockResolvedValue({ snoozes: {} });
  for (const listen of [app.resume, bridge.addListener])
    listen.mockResolvedValue({ remove: app.remove });
  for (const watch of [app.watch, app.writes, app.lengthChanged]) watch.mockReturnValue(app.remove);
});

async function watch() {
  const { watchNativeReminders } = await import('./nativeReminders');
  const stop = watchNativeReminders(true);
  await vi.waitFor(() => expect(app.watch).toHaveBeenCalled());
  app.watch.mock.calls[0]![0]([alarm]);
  return stop;
}

describe('Android reminder bridge', () => {
  it.each([
    [true, 'granted', 'on'],
    [false, 'granted', 'off'],
    [false, 'prompt', 'off'],
    [true, 'denied', 'blocked'],
  ])('reads enabled=%s with permission=%s as %s', async (enabled, permission, state) => {
    bridge.status.mockResolvedValue({ enabled, permission, hour24: true });
    const { nativeReminders } = await import('./nativeReminders');
    expect(await nativeReminders.state()).toBe(state);
    expect(app.hour12).toHaveBeenCalledWith(false);
  });

  it('hands over the active session, schedule, snooze preference and changes to outbox state', async () => {
    const stop = await watch();
    expect(bridge.sync).toHaveBeenCalledWith({
      account: 'alice',
      token: 'session',
      server: 'https://throw.example',
      protocol: '1',
      alarms: [alarm],
      snoozeMinutes: 15,
      unsent: false,
    });
    app.pending.mockReturnValue(['offline-edit']);
    app.writes.mock.calls[0]![0]();
    expect(bridge.sync).toHaveBeenLastCalledWith(expect.objectContaining({ unsent: true }));
    stop();
    expect(app.remove).toHaveBeenCalled();
  });

  it('waits for a reminder to load and only acknowledges the exact snooze after its write lands', async () => {
    const until = Date.now() + 60_000;
    bridge.pendingSnoozes.mockResolvedValue({ snoozes: { [taskId]: until } });
    app.row.mockReturnValue(undefined);
    await watch();
    await vi.waitFor(() => expect(app.row).toHaveBeenCalledWith(taskId));
    expect(app.snooze).not.toHaveBeenCalled();
    expect(bridge.acknowledge).not.toHaveBeenCalled();
    let finish = () => {};
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    app.snooze.mockReturnValue({ isPersisted: { promise } });
    app.row.mockReturnValue({ snoozedUntil: null });
    app.resume.mock.calls[0]![1]({ isActive: true });
    await vi.waitFor(() => expect(app.snooze).toHaveBeenCalledWith(taskId, new Date(until)));
    expect(bridge.acknowledge).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() =>
      expect(bridge.acknowledge).toHaveBeenCalledWith({ account: 'alice', taskId, until }),
    );
  });

  it('settles a notification snooze at once while the app is in front', async () => {
    await watch();
    await vi.waitFor(() => expect(bridge.pendingSnoozes).toHaveBeenCalledTimes(1));
    const snoozed = bridge.addListener.mock.calls.find(([event]) => event === 'snoozed')![1];
    snoozed({});
    await vi.waitFor(() => expect(bridge.pendingSnoozes).toHaveBeenCalledTimes(2));
  });

  it('does not hand the departing token back after a switch', async () => {
    await watch();
    const { nativeReminders } = await import('./nativeReminders');
    await nativeReminders.clear('alice', true);
    app.watch.mock.calls[0]![0]([alarm]);
    expect(bridge.clear).toHaveBeenCalledWith({ account: 'alice', switching: true });
    expect(bridge.sync).toHaveBeenCalledTimes(1);
  });

  it('opens the task for its owner and ignores invalid tap events', async () => {
    const { nativeReminders } = await import('./nativeReminders');
    const open = vi.fn();
    const stop = nativeReminders.onOpen(open);
    const tapped = bridge.addListener.mock.calls[0]![1];
    tapped({ taskId, userId: 'alice' });
    tapped({ taskId: 'bad', userId: 'alice' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(taskId, 'alice');
    stop();
    await vi.waitFor(() => expect(app.remove).toHaveBeenCalled());
  });

  it('leaves collections alone on the web and with an older server', async () => {
    const { watchNativeReminders } = await import('./nativeReminders');
    watchNativeReminders(false)();
    app.platform.mockReturnValue('web');
    watchNativeReminders(true)();
    expect(app.watch).not.toHaveBeenCalled();
    expect(bridge.sync).not.toHaveBeenCalled();
  });
});
