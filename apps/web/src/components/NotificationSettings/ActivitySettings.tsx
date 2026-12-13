import type { NotificationSettings, Project, Workspace } from '@throw/shared';
import type { LucideIcon } from 'lucide-react';
import { AtSign, CircleDot, MessageSquare, MessagesSquare, SquarePlus } from 'lucide-react';
import { useMemo } from 'react';
import { toast } from 'sonner';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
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
 * user, the projects they muted, and whether reading notifications reads comments too. Kept on
 * the server for the account, so they apply on every device.
 */
export function ActivitySettings() {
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
