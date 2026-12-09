import { DEFAULT_SNOOZE_MINUTES, type SnoozeMinutes, snoozeMinutesSchema } from '@throw/shared';
import { getSignedInUser } from './auth';
import { readPreference, writePreference } from './storage';
import { createStore } from './store';

export type { SnoozeMinutes };

/** Per account, as the quick times are: two people may share a device (ADR 0016). */
export const snoozeKey = (userId = getSignedInUser()?.id ?? '') => `throw-snooze:${userId}`;

const cached = () => readPreference(snoozeKey(), snoozeMinutesSchema, DEFAULT_SNOOZE_MINUTES);

/**
 * How long Snooze puts a reminder off. It belongs to the user and follows them to every
 * device (`syncReminderSettings`); it is cached here so Snooze works offline.
 */
const store = createStore<SnoozeMinutes>(cached());

export const snoozeMinutes = () => store.get();

/** When a reminder snoozed now rings again. */
export const snoozeUntil = (now = Date.now()) => new Date(now + snoozeMinutes() * 60_000);

/** Where a change came from: chosen on this device, or brought from the server. */
type Source = 'device' | 'server';
type Listener = (minutes: SnoozeMinutes, from: Source) => void;

const listeners = new Set<Listener>();
export function onSnoozeChange(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function set(minutes: SnoozeMinutes, from: Source) {
  if (minutes === store.get()) return;
  store.set(minutes);
  writePreference(snoozeKey(), minutes);
  for (const listener of listeners) listener(minutes, from);
}

export const setSnoozeMinutes = (minutes: SnoozeMinutes) => set(minutes, 'device');

/** Takes the length the server holds, which is not a change to send back to it. */
export const applySnoozeMinutes = (minutes: SnoozeMinutes) => set(minutes, 'server');

export function useSnoozeMinutes(): [SnoozeMinutes, (minutes: SnoozeMinutes) => void] {
  return [store.use(), setSnoozeMinutes];
}
