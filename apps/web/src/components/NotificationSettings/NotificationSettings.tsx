import { Capacitor } from '@capacitor/core';
import type { ReminderTimes } from '@throw/shared';
import { Bell, BellRing, ChevronDown, Clock } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Collapse } from '@/components/Collapse/Collapse';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { SnoozePicker } from '@/components/SnoozePicker/SnoozePicker';
import { TimePicker } from '@/components/TimePicker/TimePicker';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useHour12 } from '@/lib/clock';
import { useNotificationsSupport } from '@/lib/compatibility';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import {
  disablePush,
  enablePush,
  type PushState,
  refreshPushState,
  sendTestPush,
  usePushState,
} from '@/lib/push';
import { formatTimeOfDay } from '@/lib/reminderFormat';
import { useReminderTimes } from '@/lib/reminderSettings';
import { useSnoozeMinutes } from '@/lib/snooze';
import { ActivitySettings } from './ActivitySettings';

/** Why notifications cannot be turned on here, for the states where they cannot. */
const UNAVAILABLE: Partial<Record<PushState, string>> = {
  'needs-install':
    'On iPhone or iPad, use Share to add Throw to your Home Screen. Open Throw from there to turn on notifications.',
  unsupported: Capacitor.isNativePlatform()
    ? 'Update the Android app to receive task reminders on this phone.'
    : 'This browser cannot receive notifications from Throw.',
  blocked: Capacitor.isNativePlatform()
    ? 'Notifications are blocked. Allow them in Throw’s Android notification settings.'
    : "Notifications are blocked. Allow them in your browser's site settings, then turn them on here.",
};

const TIMES: { key: keyof ReminderTimes; label: string }[] = [
  { key: 'morning', label: 'Morning' },
  { key: 'afternoon', label: 'Afternoon' },
  { key: 'evening', label: 'Evening' },
];

const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : 'Try again in a moment.';

/**
 * One quick time, set on the same dial as a reminder's time. The dial opens in place under its
 * row, on a phone as on a desktop, and the time is saved as it closes: dragging round it passes
 * through many times, and each one saved would be a request to the server.
 */
function QuickTime({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (time: string) => void;
}) {
  // Redraws the time when the clock setting changes.
  useHour12();
  const [draft, setDraft] = useState<string | null>(null);
  const reduced = useReducedMotion();
  const id = useId();
  const open = draft !== null;
  const shown = draft ?? value;
  const toggle = () => {
    haptics.toggle();
    if (!open) {
      setDraft(value);
      return;
    }
    if (draft !== value) onChange(draft);
    setDraft(null);
  };
  return (
    <div>
      <SettingsRow icon={Clock} label={label}>
        <Button
          variant="ghost"
          aria-label={`${label} time: ${formatTimeOfDay(shown)}`}
          aria-expanded={open}
          aria-controls={id}
          onClick={toggle}
          className="h-10 min-w-24 rounded-xl bg-foreground/[0.06] font-medium text-base tabular-nums hover:bg-foreground/[0.1] hover:text-foreground"
        >
          {formatTimeOfDay(shown)}
          <motion.span
            aria-hidden
            animate={{ rotate: open ? 180 : 0 }}
            transition={reduced ? { duration: 0 } : springs.snappy}
            className="flex"
          >
            <ChevronDown className="size-4 text-muted-foreground" />
          </motion.span>
        </Button>
      </SettingsRow>
      <Collapse open={open}>
        <div id={id} className="flex flex-col items-center gap-3 px-4 pb-4">
          <TimePicker value={shown} onChange={setDraft} className="w-full max-w-72" />
          <Button size="sm" onClick={toggle} className="min-w-24 rounded-xl">
            Done
          </Button>
        </div>
      </Collapse>
    </div>
  );
}

/**
 * Settings > Notifications (ADR 0021): whether this browser shows reminders, how long Snooze
 * lasts and what the quick times stand for. The last two follow the user to every device, as
 * the activity settings below them do, where the server keeps notifications (ADR 0023).
 */
export function NotificationSettings() {
  const state = usePushState();
  const [busy, setBusy] = useState(false);
  const [times, setTimes] = useReminderTimes();
  const [snooze, setSnooze] = useSnoozeMinutes();
  const activity = useNotificationsSupport();
  useEffect(() => {
    void refreshPushState();
  }, []);

  const unavailable = state ? UNAVAILABLE[state] : undefined;

  async function toggle(on: boolean) {
    haptics.toggle();
    setBusy(true);
    try {
      if (on) await enablePush();
      else await disablePush();
    } catch (error) {
      toast.error(`Notifications could not be turned ${on ? 'on' : 'off'}`, {
        description: message(error),
      });
      await refreshPushState();
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    try {
      await sendTestPush();
      toast('Test notification sent');
    } catch (error) {
      toast.error('The test notification was not sent', { description: message(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title={Capacitor.isNativePlatform() ? 'This phone' : 'This browser'}
        description={
          unavailable ??
          (Capacitor.isNativePlatform()
            ? 'Task reminders ring on this phone, including while offline.'
            : activity
              ? 'Reminders, and the activity you choose to push, ring as notifications here. Turn them on in each browser you want them in.'
              : 'Reminders ring as notifications here. Turn them on in each browser you want them in.')
        }
      >
        {/* Where they cannot be turned on, the section only says why. */}
        {unavailable === undefined && (
          <SettingsRow icon={Bell} label="Reminder notifications">
            <Switch
              aria-label="Reminder notifications"
              checked={state === 'on'}
              disabled={busy || state === null}
              onCheckedChange={toggle}
            />
          </SettingsRow>
        )}
        {state === 'on' && (
          <SettingsRow icon={BellRing} label="Test notification">
            <Button variant="secondary" size="sm" disabled={busy} onClick={test}>
              Send
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>
      <SettingsSection title="Snooze" description="The snooze length applies on all your devices.">
        <SnoozePicker value={snooze} onChange={setSnooze} />
      </SettingsSection>
      <SettingsSection
        title="Quick times"
        description="These reminder shortcuts apply on all your devices."
      >
        {TIMES.map(({ key, label }) => (
          <QuickTime
            key={key}
            label={label}
            value={times[key]}
            onChange={(time) => setTimes({ ...times, [key]: time })}
          />
        ))}
      </SettingsSection>
      {activity && <ActivitySettings browserPush={Capacitor.isNativePlatform() ? null : state} />}
    </div>
  );
}
