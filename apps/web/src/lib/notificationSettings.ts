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
/** Changes sent and not yet answered. Only the answer to the last applies. */
let unanswered = 0;
let sending: Promise<unknown> = Promise.resolve();

/** Brings the cache in line with the server's settings. */
export async function refreshNotificationSettings() {
  try {
    await checkCompatibility();
    if (!notificationsSupported()) return;
    const changes = localChanges;
    const settings = await api.notificationSettings();
    if (localChanges === changes && unanswered === 0) save(settings);
  } catch {
    // Offline, or a server that is restarting: the cached copy stands until the next visit.
  }
}

/**
 * Shows `next` at once and sends `request`. The server answers with every setting, which
 * replaces the cache once nothing sent later is waiting. A refused change goes back to what it
 * was, unless a later change has replaced it meanwhile.
 */
function change(
  next: (settings: NotificationSettingsResponse) => NotificationSettingsResponse,
  request: () => Promise<NotificationSettingsResponse>,
  undo: (
    settings: NotificationSettingsResponse,
    before: NotificationSettingsResponse,
    shown: NotificationSettingsResponse,
  ) => NotificationSettingsResponse,
) {
  const before = currentNotificationSettings();
  const shown = next(before);
  localChanges += 1;
  unanswered += 1;
  save(shown);
  const sent = sending.then(async () => {
    try {
      const settings = await request();
      unanswered -= 1;
      if (unanswered === 0) save(settings);
    } catch (error) {
      unanswered -= 1;
      save(undo(currentNotificationSettings(), before, shown));
      throw error;
    }
  });
  sending = sent.catch(() => {});
  return sent;
}

/** Turns activity kinds on or off, or comment reads with notification reads. */
export function updateNotificationSettings(patch: UpdateNotificationSettings) {
  return change(
    (settings) => ({ ...settings, ...patch }),
    () => api.updateNotificationSettings(patch),
    (settings, before, shown) => {
      const undone = { ...settings };
      for (const field of Object.keys(patch) as (keyof UpdateNotificationSettings)[]) {
        if (settings[field] === shown[field]) Object.assign(undone, { [field]: before[field] });
      }
      return undone;
    },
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
    (settings) =>
      settings.mutedProjectIds.includes(projectId) === muted
        ? {
            ...settings,
            mutedProjectIds: withProject(settings.mutedProjectIds, projectId, !muted),
          }
        : settings,
  );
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
