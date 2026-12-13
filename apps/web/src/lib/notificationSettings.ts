import {
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationSettingsResponse,
  notificationSettingsResponseSchema,
  type UpdateNotificationSettings,
} from '@throw/shared';
import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { getSignedInUser } from './auth';
import {
  checkCompatibility,
  notificationsSupported,
  useNotificationsSupport,
} from './compatibility';
import { getServerUrl } from './serverUrl';
import { readPreference, writePreference } from './storage';

/**
 * Which activity counts for the signed-in user and the projects they muted (ADR 0023). The
 * server keeps them; each account's last answer is cached per server here, so the page and
 * `markCommentsReadOnNotificationRead` read them offline, and an account switched to never sees
 * another's. Changes are sent straight away, one after another, and need a connection.
 */

export const DEFAULT_SETTINGS: NotificationSettingsResponse = {
  ...DEFAULT_NOTIFICATION_SETTINGS,
  mutedProjectIds: [],
};

/** The cache's storage key: per server and account (ADR 0016). */
export function notificationSettingsKey(userId: string | null | undefined) {
  return userId ? `throw-notification-settings:${getServerUrl()}:${userId}` : null;
}

const currentKey = () => notificationSettingsKey(getSignedInUser()?.id);

let state: { key: string | null; settings: NotificationSettingsResponse } | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The signed-in account's settings as last known here, or the defaults. */
export function currentNotificationSettings(): NotificationSettingsResponse {
  const key = currentKey();
  if (state?.key !== key) {
    state = {
      key,
      settings: key
        ? readPreference(key, notificationSettingsResponseSchema, DEFAULT_SETTINGS)
        : DEFAULT_SETTINGS,
    };
  }
  return state.settings;
}

function save(settings: NotificationSettingsResponse) {
  const key = currentKey();
  state = { key, settings };
  if (key) {
    try {
      writePreference(key, settings);
    } catch {
      // The live answer still applies when the offline copy cannot be written.
    }
  }
  for (const listener of listeners) listener();
}

/** Counts changes made here, so an answer the server gave before one is not applied over it. */
let localChanges = 0;
/** What the server last confirmed, while changes made since are unanswered. */
let confirmed: NotificationSettingsResponse | null = null;
/** Changes sent and not yet answered, oldest first. */
const pending: {
  apply: (settings: NotificationSettingsResponse) => NotificationSettingsResponse;
}[] = [];
let sending: Promise<unknown> = Promise.resolve();

/** Brings the cache in line with the server's settings. */
export async function refreshNotificationSettings() {
  try {
    await checkCompatibility();
    if (!notificationsSupported()) return;
    const changes = localChanges;
    const settings = await api.notificationSettings();
    if (localChanges === changes && pending.length === 0) save(settings);
  } catch {
    // Offline, or a server that is restarting: the cached copy stands until the next visit.
  }
}

/** The confirmed settings with every change still waiting on top, in the order they were made. */
function showPending() {
  if (!confirmed) return;
  save(pending.reduce((settings, change) => change.apply(settings), confirmed));
  if (pending.length === 0) confirmed = null;
}

/**
 * Shows `apply`'s change at once and sends `request`, after any change sent before it. The
 * server answers with every setting, which becomes what it confirmed; a refused change is
 * dropped. Either way the cache shows what the server confirmed with the changes still waiting.
 */
function change(
  apply: (settings: NotificationSettingsResponse) => NotificationSettingsResponse,
  request: () => Promise<NotificationSettingsResponse>,
) {
  if (pending.length === 0) confirmed = currentNotificationSettings();
  const entry = { apply };
  pending.push(entry);
  localChanges += 1;
  save(apply(currentNotificationSettings()));
  const settle = () => {
    pending.splice(pending.indexOf(entry), 1);
    showPending();
  };
  const sent = sending.then(async () => {
    try {
      confirmed = await request();
    } catch (error) {
      settle();
      throw error;
    }
    settle();
  });
  sending = sent.catch(() => {});
  return sent;
}

/** Turns activity kinds on or off, or comment reads with notification reads. */
export function updateNotificationSettings(patch: UpdateNotificationSettings) {
  return change(
    (settings) => ({ ...settings, ...patch }),
    () => api.updateNotificationSettings(patch),
  );
}

const withProject = (ids: readonly string[], projectId: string, muted: boolean) =>
  muted
    ? ids.includes(projectId)
      ? [...ids]
      : [...ids, projectId].sort()
    : ids.filter((id) => id !== projectId);

/** Mutes a project's activity for the user, mentions included, or unmutes it. */
export function setProjectMuted(projectId: string, muted: boolean) {
  return change(
    (settings) => ({
      ...settings,
      mutedProjectIds: withProject(settings.mutedProjectIds, projectId, muted),
    }),
    () => api.muteProjectNotifications(projectId, muted),
  );
}

/**
 * Keeps the cache current while the app runs: at launch and whenever it comes back into view,
 * so reads that follow `markCommentsReadOnNotificationRead` use what the user chose on any device.
 */
export function watchNotificationSettings() {
  const refresh = () => {
    if (document.visibilityState === 'visible') void refreshNotificationSettings();
  };
  refresh();
  document.addEventListener('visibilitychange', refresh);
  return () => document.removeEventListener('visibilitychange', refresh);
}

/**
 * The account's notification settings, kept current, and fetched again whenever a component
 * that shows them mounts on a server that keeps them.
 */
export function useNotificationSettings() {
  const supported = useNotificationsSupport();
  const settings = useSyncExternalStore(subscribe, currentNotificationSettings);
  useEffect(() => {
    if (supported) void refreshNotificationSettings();
  }, [supported]);
  return settings;
}
