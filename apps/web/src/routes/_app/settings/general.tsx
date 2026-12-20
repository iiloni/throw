import { createFileRoute } from '@tanstack/react-router';
import { AppIconPicker } from '@/components/AppIconPicker/AppIconPicker';
import { BoardSettingsControls } from '@/components/Board/BoardSettingsPanel';
import { ClockPicker } from '@/components/ClockPicker/ClockPicker';
import { SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { ThemePicker } from '@/components/ThemePicker/ThemePicker';
import { useClockPreference } from '@/lib/clock';
import { useThemePreference } from '@/lib/theme';

export const Route = createFileRoute('/_app/settings/general')({ component: GeneralSettings });

function GeneralSettings() {
  const [theme, setTheme] = useThemePreference();
  const [clock, setClock] = useClockPreference();
  return (
    <div className="flex flex-col gap-6">
      <SettingsSection title="Appearance">
        <ThemePicker value={theme} onChange={setTheme} />
      </SettingsSection>
      <SettingsSection
        title="Time format"
        description="How times of day are written on this device, as in reminders."
      >
        <ClockPicker value={clock} onChange={setClock} />
      </SettingsSection>
      <AppIconPicker />
      <SettingsSection
        title="Board"
        description="The default for every board. A project board can set any of these for itself in its board settings."
      >
        <div className="px-4 py-1.5">
          <BoardSettingsControls includeTheme={false} boardId={null} />
        </div>
      </SettingsSection>
    </div>
  );
}
