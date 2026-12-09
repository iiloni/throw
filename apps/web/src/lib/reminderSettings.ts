import { DEFAULT_REMINDER_TIMES, type ReminderTimes, reminderTimesSchema } from '@throw/shared';
import { z } from 'zod';
import { api } from './api';
import { getSignedInUser } from './auth';
import { checkCompatibility, remindersSupported } from './compatibility';
import { applySnoozeMinutes, onSnoozeChange, snoozeKey, snoozeMinutes } from './snooze';
import { readPreference, writePreference } from './storage';
import { createStore } from './store';
import { deviceTimeZone, setAccountTimeZone } from './timeZones';

const userId = () => getSignedInUser()?.id ?? '';
const timesKey = () => `throw-reminder-times:${userId()}`;
/** Set while a change made on this device has not reached the server. */
const timesUnsentKey = () => `${timesKey()}:unsent`;
const snoozeUnsentKey = () => `${snoozeKey()}:unsent`;
/** The zone this device last told the server it is in, per account (ADR 0021). */
export const reportedZoneKey = (user: string) => `throw-time-zone:${user}`;
/** The zone the server keeps for the user, which floating reminders ring in, kept for offline. */
export const accountZoneKey = (user: string) => `throw-reminder-zone:${user}`;

const zoneSchema = z.string().nullable();
setAccountTimeZone(readPreference(accountZoneKey(userId()), zoneSchema, null));

function learnAccountZone(user: string, timeZone: string) {
  setAccountTimeZone(timeZone);
  writePreference(accountZoneKey(user), timeZone);
}

/** Counts changes made here, so an answer the server gave before one is not applied over it. */
let localChanges = 0;

const flag = z.boolean();
const isUnsent = (key: string) => readPreference(key, flag, false);

const reminderTimes = createStore<ReminderTimes>(
  readPreference(timesKey(), reminderTimesSchema, DEFAULT_REMINDER_TIMES),
);

let sending: Promise<void> = Promise.resolve();

/**
 * One after another, so the server ends on the last change, and only it clears the flag.
 * Only what was changed here is sent: a device that has not yet fetched the user's settings
 * would otherwise write its defaults over the rest.
 */
function sendReminderSettings() {
  sending = sending.then(async () => {
    const times = isUnsent(timesUnsentKey()) ? reminderTimes.get() : undefined;
    const snooze = isUnsent(snoozeUnsentKey()) ? snoozeMinutes() : undefined;
    if (times === undefined && snooze === undefined) return;
    if (!remindersSupported()) return;
    try {
      await api.saveReminderSettings({ times, snoozeMinutes: snooze, timeZone: deviceTimeZone() });
      if (times !== undefined && reminderTimes.get() === times)
        writePreference(timesUnsentKey(), false);
      if (snooze !== undefined && snoozeMinutes() === snooze)
        writePreference(snoozeUnsentKey(), false);
    } catch {
      // Offline: `syncReminderSettings` sends it at the next launch or return to the app.
    }
  });
  return sending;
}

/** The quick times belong to the user and follow them to every device. */
export function setReminderTimes(times: ReminderTimes) {
  localChanges += 1;
  reminderTimes.set(times);
  writePreference(timesKey(), times);
  writePreference(timesUnsentKey(), true);
  void sendReminderSettings();
}

// The snooze length follows the user too, and is sent with the times.
onSnoozeChange((_minutes, from) => {
  if (from !== 'device') return;
  localChanges += 1;
  writePreference(snoozeUnsentKey(), true);
  void sendReminderSettings();
});

/**
 * The times of day the quick choices (Morning, Afternoon, Evening) stand for. They are kept
 * on the server and cached here, so the choices are there offline.
 */
export function useReminderTimes(): [ReminderTimes, (times: ReminderTimes) => void] {
  return [reminderTimes.use(), setReminderTimes];
}

export const currentReminderTimes = () => reminderTimes.get();

/**
 * Tells the server which zone this device is in: on first use, and again when it moves.
 * Only a move may replace a zone another device reported (ADR 0021), so the first report
 * says it is not a change.
 */
export async function reportTimeZone(user: string) {
  const key = reportedZoneKey(user);
  const timeZone = deviceTimeZone();
  const reported = readPreference(key, zoneSchema, null);
  if (reported === timeZone) return;
  const { timeZone: kept } = await api.reportTimeZone({ timeZone, changed: reported !== null });
  writePreference(key, timeZone);
  learnAccountZone(user, kept);
}

/**
 * Run at launch and when the app comes back into view. Reports the device's zone, so floating
 * reminders ring by the clock where the user is, and brings the quick times and the snooze
 * length in line with the server's.
 */
export async function syncReminderSettings(user: string) {
  try {
    // A first launch knows nothing of the server yet.
    await checkCompatibility();
    if (!remindersSupported()) return;
    await reportTimeZone(user);
    await sendReminderSettings();
    const changes = localChanges;
    const { timeZone, times, snoozeMinutes: snooze } = await api.reminderSettings();
    if (timeZone) learnAccountZone(user, timeZone);
    // A change made here since is newer than this answer, even once it has been sent.
    if (localChanges !== changes) return;
    // A change made here that has not reached the server is newer than its answer.
    if (!isUnsent(timesUnsentKey())) {
      reminderTimes.set(times);
      writePreference(timesKey(), times);
    }
    if (!isUnsent(snoozeUnsentKey())) applySnoozeMinutes(snooze);
  } catch {
    // Offline, or a server that is restarting: the next launch or return tries again.
  }
}
