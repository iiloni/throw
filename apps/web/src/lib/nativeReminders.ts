import { App } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core';
import { API_PROTOCOL_VERSION, type ReminderAlarm } from '@throw/shared';
import { z } from 'zod';
import { getAuthToken, getSignedInUser } from './auth';
import { setSystemHour12 } from './clock';
import { getServerUrl } from './serverUrl';
import { onSnoozeChange, snoozeMinutes } from './snooze';
import { getPendingWriteIds, subscribeToSyncStatus } from './syncStatus';

const statusSchema = z.object({
  enabled: z.boolean(),
  permission: z.enum(['granted', 'prompt', 'denied']),
  hour24: z.boolean(),
});
const pendingSchema = z.object({ snoozes: z.record(z.uuid(), z.number().int()) });
const openSchema = z.object({ taskId: z.uuid(), userId: z.string().min(1) });

const plugin = registerPlugin<{
  status(): Promise<unknown>;
  enable(): Promise<unknown>;
  disable(): Promise<unknown>;
  test(): Promise<void>;
  clear(options: { account?: string; switching: boolean }): Promise<void>;
  sync(options: {
    account: string;
    server: string;
    token: string;
    protocol: string;
    alarms: ReminderAlarm[];
    snoozeMinutes: number;
    unsent: boolean;
  }): Promise<void>;
  pendingSnoozes(options: { account: string }): Promise<unknown>;
  acknowledge(options: { account: string; taskId: string; until: number }): Promise<void>;
  addListener(
    event: 'open' | 'snoozed',
    listener: (event: unknown) => void,
  ): Promise<PluginListenerHandle>;
}>('Reminders');

// Nothing from this page may restore the session after an account switch or sign-out.
let cleared = false;

// Live reload may serve the new page to an APK built before the plugin was registered.
const available = () =>
  Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('Reminders');

export const nativeReminders = {
  async state() {
    if (!available()) return 'unsupported';
    const state = statusSchema.parse(await plugin.status());
    setSystemHour12(!state.hour24);
    if (state.permission === 'denied') return 'blocked';
    return state.enabled && state.permission === 'granted' ? 'on' : 'off';
  },
  enable: () => plugin.enable(),
  disable: () => plugin.disable(),
  /** Turns them on again without asking for anything: nobody has tapped. */
  async resume() {
    if (!available()) return;
    const { permission } = statusSchema.parse(await plugin.status());
    if (permission === 'granted') await plugin.enable();
  },
  test: () => plugin.test(),
  clear(account?: string, switching = false) {
    if (!account || account === getSignedInUser()?.id) cleared = true;
    return available() ? plugin.clear({ account, switching }) : Promise.resolve();
  },
  onOpen(open: (taskId: string, userId: string) => void) {
    if (!available()) return () => {};
    const listening = plugin.addListener('open', (event) => {
      const parsed = openSchema.safeParse(event);
      if (parsed.success) open(parsed.data.taskId, parsed.data.userId);
    });
    return () => void listening.then((listener) => listener.remove());
  },
};

/** Collections belong to the signed-in shell. Notification settings and auth can load without opening them. */
export function watchNativeReminders(supported: boolean) {
  if (!available()) return () => {};
  const account = getSignedInUser()?.id;
  if (!account) return () => {};
  const failed = (error: unknown) => console.error('Could not sync Android reminders', error);
  let active = true;
  const current = () => active && !cleared && getSignedInUser()?.id === account;
  const cleanups: (() => void)[] = [];
  let onResume = () => {};
  const status = () => void nativeReminders.state().catch(failed);
  status();
  const resumed = App.addListener('appStateChange', ({ isActive }) => {
    if (!isActive || !current()) return;
    status();
    onResume();
  });

  async function start(owner: string) {
    const [{ watchReminderAlarms, remindersCollection }, { snoozeReminder }] = await Promise.all([
      import('./collections'),
      import('./reminders'),
    ]);
    if (!current()) return;
    let alarms: ReminderAlarm[] | null = null;
    const unsent = () => getPendingWriteIds().length > 0;
    let wasUnsent = unsent();
    const tell = () => {
      const token = getAuthToken();
      if (!current() || !token || alarms === null) return;
      wasUnsent = unsent();
      void plugin
        .sync({
          account: owner,
          server: getServerUrl(),
          token,
          protocol: String(API_PROTOCOL_VERSION),
          alarms,
          snoozeMinutes: snoozeMinutes(),
          unsent: wasUnsent,
        })
        .catch(failed);
    };
    const writing = new Set<string>();
    const settle = async () => {
      const { snoozes } = pendingSchema.parse(await plugin.pendingSnoozes({ account: owner }));
      for (const [taskId, until] of Object.entries(snoozes)) {
        if (!current()) return;
        const acknowledge = () => plugin.acknowledge({ account: owner, taskId, until });
        const reminder = remindersCollection.get(taskId);
        const action = `${taskId}:${until}`;
        if (until <= Date.now() || (!unsent() && reminder?.snoozedUntil?.getTime() === until)) {
          await acknowledge();
        } else if (reminder && reminder.snoozedUntil?.getTime() !== until && !writing.has(action)) {
          const write = snoozeReminder(taskId, new Date(until));
          if (!write) continue;
          writing.add(action);
          void write.isPersisted.promise
            .then(acknowledge, failed)
            .finally(() => writing.delete(action))
            .catch(failed);
        }
      }
    };
    onResume = () => {
      tell();
      void settle().catch(failed);
    };
    // A notification's Snooze while the page is in front reaches the outbox without a resume.
    const snoozed = plugin.addListener('snoozed', () => {
      if (current()) void settle().catch(failed);
    });
    cleanups.push(
      () => void snoozed.then((listener) => listener.remove()),
      watchReminderAlarms((rows) => {
        alarms = rows;
        onResume();
      }),
      onSnoozeChange(tell),
      subscribeToSyncStatus(() => {
        if (unsent() !== wasUnsent) tell();
      }),
    );
  }

  if (supported) void start(account).catch(failed);
  return () => {
    active = false;
    for (const stop of cleanups) stop();
    void resumed.then((listener) => listener.remove());
  };
}
