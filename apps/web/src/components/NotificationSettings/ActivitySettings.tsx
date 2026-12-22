import type { NotificationSettings, Project, Workspace } from '@throw/shared';
import type { LucideIcon } from 'lucide-react';
import { AtSign, CircleDot, MessageSquare, MessagesSquare, SquarePlus } from 'lucide-react';
import { useMemo } from 'react';
import { toast } from 'sonner';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import {
  SegmentedChoice,
  type SegmentedOption,
} from '@/components/SegmentedChoice/SegmentedChoice';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Switch } from '@/components/ui/switch';
import { useProjects, useWorkspaces } from '@/lib/collections';
import { haptics } from '@/lib/haptics';
import {
  setProjectMuted,
  updateNotificationSettings,
  useNotificationSettings,
} from '@/lib/notificationSettings';
import { projectsIn } from '@/lib/projects';
import type { PushState } from '@/lib/push';
import { workspacesInOrder } from '@/lib/workspaces';

type Trigger = keyof Pick<
  NotificationSettings,
  'mentionsAndReplies' | 'comments' | 'statusChanges' | 'newTasks'
>;

const TRIGGERS: { key: Trigger; label: string; icon: LucideIcon }[] = [
  { key: 'mentionsAndReplies', label: 'Mentions and replies', icon: AtSign },
  { key: 'comments', label: 'New comments', icon: MessageSquare },
  { key: 'statusChanges', label: 'Status changes', icon: CircleDot },
  { key: 'newTasks', label: 'New tasks', icon: SquarePlus },
];

type PushMode = NotificationSettings['pushMode'];

const PUSH_MODES = [
  { value: 'off', label: 'Off' },
  { value: 'mentions', label: 'Mentions' },
  { value: 'all', label: 'All' },
] as const satisfies readonly SegmentedOption<PushMode>[];

const PUSH_MODE_HINTS: Record<PushMode, string> = {
  off: 'Activity stays in Throw and rings nowhere.',
  mentions: 'Rings when someone mentions you or replies to your comment.',
  all: 'Rings for all the activity chosen above.',
};

/** Where the chosen activity rings, given this browser's notifications (`usePushState`). */
const BROWSER_HINTS: Partial<Record<PushState, string>> = {
  on: 'It rings in every browser with notifications on, this one included.',
  off: 'Notifications are off in this browser: turn them on above to get it here.',
  blocked: 'Notifications are blocked in this browser, so it rings only in others.',
  'needs-install': 'This device rings only once Throw is added to its Home Screen.',
};

/** What the push choice means here, given the activity chosen and this browser's notifications. */
function pushDescription(settings: NotificationSettings, browser: PushState) {
  const mode = settings.pushMode;
  if (mode === 'off') return PUSH_MODE_HINTS.off;
  // Pushes follow the kinds of activity above: Mentions rings for nothing without them.
  if (mode === 'mentions' && !settings.mentionsAndReplies)
    return 'Rings for mentions and replies, which are turned off above, so nothing rings yet.';
  const here = BROWSER_HINTS[browser];
  return here ? `${PUSH_MODE_HINTS[mode]} ${here}` : PUSH_MODE_HINTS[mode];
}

function saved(change: Promise<unknown>) {
  change.catch(() =>
    toast.error('The change could not be saved', {
      description: 'Check your connection and try again.',
    }),
  );
}

/** One workspace's projects, each with a switch that mutes or unmutes it. */
function ProjectMutes({
  title,
  projects,
  muted,
}: {
  title: string;
  projects: Project[];
  muted: ReadonlySet<string>;
}) {
  return (
    <SettingsSection
      title={title}
      description="A project turned off sends you no activity, mentions included."
    >
      {projects.map((project) => (
        <SettingsRow
          key={project.id}
          label={
            <span className="flex min-w-0 items-center gap-3">
              <span
                data-color={project.color}
                className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-tint text-tint-accent"
              >
                <ProjectIcon name={project.icon} className="size-4" />
              </span>
              <span className="min-w-0 break-words">{project.name}</span>
            </span>
          }
        >
          <Switch
            aria-label={`Activity from ${project.name}`}
            checked={!muted.has(project.id)}
            onCheckedChange={(on) => {
              haptics.toggle();
              saved(setProjectMuted(project.id, !on));
            }}
          />
        </SettingsRow>
      ))}
    </SettingsSection>
  );
}

/**
 * Settings > Notifications' activity (ADR 0023): which changes others make count for the
 * user, which of them ring as Web Push, the projects they muted, and whether reading
 * notifications reads comments too. Kept on the server for the account, so they apply on every
 * device. `browserPush` is this browser's notification state; the push choice shows only where
 * a browser can take Web Push (not in the Android app, which rings reminders alone).
 */
export function ActivitySettings({ browserPush = null }: { browserPush?: PushState | null }) {
  const settings = useNotificationSettings();
  const { workspaces } = useWorkspaces();
  const { projects } = useProjects();
  const muted = useMemo(() => new Set(settings.mutedProjectIds), [settings.mutedProjectIds]);
  const groups = useMemo(
    () =>
      workspacesInOrder(workspaces)
        .map((workspace: Workspace) => ({
          workspace,
          projects: projectsIn(projects, workspace.id),
        }))
        .filter((group) => group.projects.length > 0),
    [workspaces, projects],
  );

  const set = (patch: Partial<NotificationSettings>) => {
    haptics.toggle();
    saved(updateNotificationSettings(patch));
  };

  return (
    <>
      <SettingsSection
        title="Activity"
        description="What people, agents and GitHub do on your tasks. Your own edits never notify you."
      >
        {TRIGGERS.map(({ key, label, icon }) => (
          <SettingsRow key={key} icon={icon} label={label}>
            <Switch
              aria-label={label}
              checked={settings[key]}
              onCheckedChange={(on) => set({ [key]: on })}
            />
          </SettingsRow>
        ))}
      </SettingsSection>
      {browserPush !== null && browserPush !== 'unsupported' && (
        <SettingsSection
          title="Push notifications"
          description={pushDescription(settings, browserPush)}
        >
          <SegmentedChoice
            legend="Push notifications for activity"
            options={PUSH_MODES}
            value={settings.pushMode}
            onChange={(pushMode) => saved(updateNotificationSettings({ pushMode }))}
          />
        </SettingsSection>
      )}
      {groups.map(({ workspace, projects: shown }) => (
        <ProjectMutes
          key={workspace.id}
          title={groups.length > 1 ? `Projects in ${workspace.name}` : 'Projects'}
          projects={shown}
          muted={muted}
        />
      ))}
      <SettingsSection
        title="Reading"
        description="Marking a notification read also clears its task’s unread comments."
      >
        <SettingsRow icon={MessagesSquare} label="Also mark comments read">
          <Switch
            aria-label="Also mark comments read"
            checked={settings.markCommentsReadOnNotificationRead}
            onCheckedChange={(on) => set({ markCommentsReadOnNotificationRead: on })}
          />
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
