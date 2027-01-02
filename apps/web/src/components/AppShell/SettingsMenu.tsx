import { useNavigate } from '@tanstack/react-router';
import { RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { useShell } from '@/components/AppShell/shell';
import { useBoardToggles, useSettingsEditor } from '@/components/Board/BoardSettingsPanel';
import { useSettingsTarget } from '@/components/Board/state';
import { UpdateDot } from '@/components/UpdateDot/UpdateDot';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useNotificationsSupport, useRemindersSupport } from '@/lib/compatibility';
import { SETTINGS_TABS, useAdminAccess } from '@/lib/settings';
import { UPDATE_READY_DESCRIPTION, useUpdateReady } from '@/lib/updateReady';

/**
 * A right click on the rail's Settings: the board on screen's display toggles, then each
 * Settings page to go straight to. Content mounts only while open, so the rail reads none of it.
 */
export function SettingsContextMenu({
  children,
  onLeave,
}: {
  children: ReactNode;
  /** Runs as a Settings page is chosen, to close a menu that holds the control. */
  onLeave?: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label="Quick settings" data-settings-menu="">
        <SettingsMenuContent onLeave={onLeave} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function SettingsMenuContent({ onLeave }: { onLeave?: () => void }) {
  const shell = useShell();
  const navigate = useNavigate();
  const admin = useAdminAccess();
  const updateReady = useUpdateReady();
  const reminders = useRemindersSupport();
  const activity = useNotificationsSupport();
  return (
    <>
      {shell.board && <BoardToggles />}
      <ContextMenuGroup>
        <ContextMenuLabel>Settings</ContextMenuLabel>
        {SETTINGS_TABS.filter(
          (tab) =>
            (tab.section === 'User' || admin) &&
            (tab.path !== '/settings/notifications' || reminders || activity),
        ).map(({ path, label, icon: Icon }) => (
          <ContextMenuItem
            key={path}
            aria-description={
              path === '/settings/update' && updateReady ? UPDATE_READY_DESCRIPTION : undefined
            }
            onSelect={() => {
              onLeave?.();
              void navigate({ to: path });
            }}
          >
            <Icon aria-hidden />
            {label}
            {path === '/settings/update' && <UpdateDot className="ml-auto" />}
          </ContextMenuItem>
        ))}
      </ContextMenuGroup>
    </>
  );
}

/**
 * The board on screen's display toggles. On a project board they set its own values, as its
 * board settings do, marking the ones it sets and offering to put them all back on the
 * default; Scrollbars, which no board sets alone, still changes the default.
 */
function BoardToggles() {
  const boardId = useSettingsTarget();
  const editor = useSettingsEditor(boardId, 'board');
  const toggles = useBoardToggles(editor, { appWide: true });
  return (
    <>
      <ContextMenuGroup>
        <ContextMenuLabel>{editor.own ? 'This board' : 'Board display'}</ContextMenuLabel>
        {toggles.map(({ key, label, checked, onChange, source }) => (
          <ContextMenuCheckboxItem
            key={key}
            checked={checked}
            onCheckedChange={onChange}
            data-setting-source={source ?? undefined}
            // A display toggle shows its effect on the board behind, so the menu stays for the next.
            onSelect={(event) => event.preventDefault()}
          >
            {label}
            {source === 'board' && (
              <span className="ml-auto pl-4 text-muted-foreground text-xs">This board</span>
            )}
          </ContextMenuCheckboxItem>
        ))}
        {editor.overridden > 0 && (
          <ContextMenuItem onSelect={() => editor.reset()}>
            <RotateCcw aria-hidden />
            Reset this board to the default
          </ContextMenuItem>
        )}
      </ContextMenuGroup>
      <ContextMenuSeparator />
    </>
  );
}
