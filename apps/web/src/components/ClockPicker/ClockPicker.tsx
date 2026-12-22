import { SegmentedChoice } from '@/components/SegmentedChoice/SegmentedChoice';
import type { ClockPreference } from '@/lib/clock';

const CLOCKS = [
  { value: 'automatic', label: 'Automatic' },
  { value: '12h', label: '12 hour' },
  { value: '24h', label: '24 hour' },
] as const satisfies ReadonlyArray<{ value: ClockPreference; label: string }>;

/** How times of day are written: as the browser's language does, or 12 or 24 hour. */
export function ClockPicker({
  value,
  onChange,
}: {
  value: ClockPreference;
  onChange: (clock: ClockPreference) => void;
}) {
  return (
    <SegmentedChoice legend="Time format" options={CLOCKS} value={value} onChange={onChange} />
  );
}
