import { SegmentedChoice } from '@/components/SegmentedChoice/SegmentedChoice';
import type { SnoozeMinutes } from '@/lib/snooze';

const LENGTHS = [
  { value: 15, label: '15 min' },
  { value: 30, label: '30 min' },
  { value: 60, label: '1 hr' },
] as const satisfies ReadonlyArray<{ value: SnoozeMinutes; label: string }>;

/** How long Snooze puts a reminder off. */
export function SnoozePicker({
  value,
  onChange,
}: {
  value: SnoozeMinutes;
  onChange: (minutes: SnoozeMinutes) => void;
}) {
  return (
    <SegmentedChoice legend="Snooze length" options={LENGTHS} value={value} onChange={onChange} />
  );
}
