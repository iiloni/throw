import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import {
  preferenceSnapshot,
  readPreference,
  usePersistentState,
  watchPreferences,
} from './storage';

export const CLOCK_KEY = 'throw-clock';

const clockPreferenceSchema = z.enum(['automatic', '12h', '24h']);
export type ClockPreference = z.infer<typeof clockPreferenceSchema>;

/**
 * How this device writes times of day. A page cannot read the system's 12 or 24 hour switch,
 * only what the browser's language defaults to, so the choice is the user's, as in Catch.
 */
export function useClockPreference() {
  return usePersistentState(CLOCK_KEY, clockPreferenceSchema, 'automatic');
}

const storedPreference = () => readPreference(CLOCK_KEY, clockPreferenceSchema, 'automatic');

const localeHour12 = () =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 === true;

const resolve = (preference: ClockPreference) =>
  preference === 'automatic' ? localeHour12() : preference === '12h';

/** Whether hours run 1 to 12 with AM and PM, outside React. */
export const isHour12 = () => resolve(storedPreference());

/**
 * Whether hours run 1 to 12 with AM and PM. A component that shows a time calls this so it
 * redraws when the setting changes.
 */
export function useHour12() {
  useSyncExternalStore(watchPreferences, () => preferenceSnapshot(CLOCK_KEY));
  return isHour12();
}

const formats = new Map<string, Intl.DateTimeFormat>();

function format(date: Date, dateStyle?: 'medium') {
  const preference = storedPreference();
  // The zone is part of a formatter, and a device can change zone while the app stays open.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = `${preference}:${dateStyle ?? ''}:${zone}`;
  let found = formats.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(undefined, {
      dateStyle,
      timeStyle: 'short',
      ...(preference === '12h' && { hour12: true }),
      ...(preference === '24h' && { hourCycle: 'h23' as const }),
    });
    formats.set(key, found);
  }
  return found.format(date);
}

/** A time of day as the clock setting writes it: "8:00 AM" or "08:00". */
export const formatTime = (date: Date) => format(date);

/** A date with its time of day: "Oct 5, 2026, 8:00 AM". */
export const formatDateTime = (date: Date) => format(date, 'medium');
