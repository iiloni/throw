/** The zone this device is in, as an IANA name. */
export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

let accountTimeZone: string | null = null;

/** Records the zone the server keeps for the signed-in user, as it last said. */
export function setAccountTimeZone(timeZone: string | null) {
  accountTimeZone = timeZone;
}

/**
 * The zone the server rings floating reminders in: the user's, which only a device that moved
 * may change (ADR 0021), so it can differ from this device's. This device's until it is known.
 */
export const reminderClockZone = () => accountTimeZone ?? deviceTimeZone();

const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** A zone's distance from GMT at a moment, as "GMT+2" or "GMT-3:30". Empty for a zone the device does not know. */
export function timeZoneOffset(timeZone: string, at: Date) {
  try {
    let format = offsetFormats.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' });
      offsetFormats.set(timeZone, format);
    }
    return format.formatToParts(at).find((part) => part.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}
