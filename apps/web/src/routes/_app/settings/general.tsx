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
      <SettingsSection title="Time format" description="Used for reminder times on this device.">
        <ClockPicker value={clock} onChange={setClock} />
      </SettingsSection>
      <AppIconPicker />
      <SettingsSection
        title="Board"
        description="Defaults for all boards. Each project can set its own in project settings."
      >
        <div className="px-4 py-1.5">
          <BoardSettingsControls includeTheme={false} boardId={null} />
        </div>
      </SettingsSection>
    </div>
  );
}
