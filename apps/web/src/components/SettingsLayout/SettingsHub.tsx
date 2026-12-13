import { linkOptions, useRouterState } from '@tanstack/react-router';
import type { Project, Workspace } from '@throw/shared';
import { Layers } from 'lucide-react';
import type { ReactNode } from 'react';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import {
  SettingsLayout,
  type SettingsPage,
  type SettingsPageGroup,
} from '@/components/SettingsLayout/SettingsLayout';
import { useNotificationsSupport, useRemindersSupport } from '@/lib/compatibility';
import {
  GithubConnectionContext,
  useGithubConnection,
  useWorkspaceGithub,
  WorkspaceGithubContext,
} from '@/lib/githubSettings';
import { McpSettingsContext, useMcpSettings } from '@/lib/mcpSettings';
import { useDesktop } from '@/lib/media';
import { settingsSectionSchema } from '@/lib/projectSettings';
import {
  projectSettingsPageKey,
  projectSettingsPages,
  settingsGroupsFor,
  settingsPageFor,
  useAdminAccess,
  workspaceAgentsPage,
  workspaceGithubPage,
  workspaceSettingsPage,
} from '@/lib/settings';
import { useWebhookSettings, WebhookSettingsContext } from '@/lib/webhookSettings';

/** A page whose API an older server lacks is listed once the server confirms it, or while open. */
const listed = (status: string, open: boolean) =>
  status !== 'unavailable' && (status !== 'loading' || open);

/**
 * The unified Settings hub around `/settings/*`, `/w/:ws/settings` and `/w/:ws/p/:proj/settings`
 * (and `/trash`).
 * Mounted once at the shell boundary so switching between project, user and admin pages keeps the
 * sidebar, its sliding selection indicator and API availability probes intact.
 */
export function SettingsHub({
  workspace,
  project,
  children,
}: {
  workspace?: Workspace;
  project?: Project;
  children: ReactNode;
}) {
  const match = useRouterState({ select: (state) => state.matches.at(-1) });
  const pathname = match?.pathname ?? '';
  const routeId = match?.routeId;
  const admin = useAdminAccess();
  const mcp = useMcpSettings();
  const webhooks = useWebhookSettings();
  const github = useGithubConnection(project);
  const workspaceGithub = useWorkspaceGithub(workspace?.id);
  const wide = useDesktop();

  const appPage = settingsPageFor(pathname);
  const showMcp = listed(mcp.state.status, appPage?.path === '/settings/mcp');
  const showWebhooks = listed(webhooks.state.status, appPage?.path === '/settings/webhooks');
  // Reminders and activity come with a server that keeps them (ADR 0021, ADR 0023).
  const reminders = useRemindersSupport();
  const activity = useNotificationsSupport();
  const showNotifications = reminders || activity;
  // Agents come with a server whose token list offers them (THR-201).
  const agentsOpen = routeId === '/_app/w/$workspaceId/agents';
  const showAgents =
    mcp.state.status === 'ready'
      ? mcp.state.inventory.agents !== undefined
      : listed(mcp.state.status, agentsOpen);
  // Workspace repositories come with a server that connects them per workspace (THR-233).
  const githubOpen = routeId === '/_app/w/$workspaceId/github';
  const showGithub = listed(workspaceGithub.state.status, githubOpen);
  // An admin page opened before the server confirms the role is not listed, so it is not shown
  // as the open one either.
  const appHidden =
    (appPage?.section === 'Admin' && !admin) ||
    (appPage?.path === '/settings/mcp' && !showMcp) ||
    (appPage?.path === '/settings/webhooks' && !showWebhooks) ||
    (appPage?.path === '/settings/notifications' && !showNotifications);

  const projectSection =
    routeId === '/_app/w/$workspaceId/p/$projectId_/settings'
      ? settingsSectionSchema
          .catch('general')
          .parse(
            match?.search && typeof match.search === 'object' && 'section' in match.search
              ? match.search.section
              : undefined,
          )
      : null;
  const projectPages = project
    ? projectSettingsPages(project, {
        github: listed(github.state.status, projectSection === 'github'),
      })
    : [];
  const groups: SettingsPageGroup[] = [
    ...(project
      ? [
          {
            key: `project:${project.id}`,
            label: project.name,
            badge: (
              <span
                data-color={project.color}
                className="flex size-5 shrink-0 items-center justify-center rounded-md bg-tint text-tint-accent"
              >
                <ProjectIcon name={project.icon} className="size-3.5" />
              </span>
            ),
            pages: projectPages,
          },
        ]
      : []),
    ...(workspace
      ? [
          {
            key: `workspace:${workspace.id}`,
            label: workspace.name,
            badge: <Layers aria-hidden className="size-4 shrink-0" />,
            pages: [
              workspaceSettingsPage(workspace),
              ...(showAgents ? [workspaceAgentsPage(workspace)] : []),
              ...(showGithub ? [workspaceGithubPage(workspace)] : []),
            ],
          },
        ]
      : []),
    ...settingsGroupsFor(admin, {
      '/settings/mcp': showMcp,
      '/settings/webhooks': showWebhooks,
      '/settings/notifications': showNotifications,
    }),
  ];

  let current: SettingsPage | null = null;
  if (routeId === '/_app/w/$workspaceId/p/$projectId_/trash' && project) {
    const key = projectSettingsPageKey(project.id, 'trash');
    current = projectPages.find((page) => page.key === key) ?? null;
  } else if (projectSection && project) {
    const key = projectSettingsPageKey(project.id, projectSection);
    current = projectPages.find((page) => page.key === key) ?? null;
  } else if (routeId === '/_app/w/$workspaceId/settings' && workspace) {
    current = workspaceSettingsPage(workspace);
  } else if (agentsOpen && workspace && showAgents) {
    current = workspaceAgentsPage(workspace);
  } else if (githubOpen && workspace && showGithub) {
    current = workspaceGithubPage(workspace);
  } else if (!appHidden) {
    current = appPage;
  }

  const back = project
    ? {
        label: 'Back to board',
        link: linkOptions({
          to: '/w/$workspaceId/p/$projectId',
          params: { workspaceId: project.workspaceId, projectId: project.id },
          search: { view: 'board' as const },
        }),
      }
    : undefined;

  return (
    <McpSettingsContext value={mcp}>
      <WebhookSettingsContext value={webhooks}>
        <GithubConnectionContext value={github}>
          <WorkspaceGithubContext value={workspaceGithub}>
            <SettingsLayout
              title="Settings"
              groups={groups}
              current={current}
              wide={wide}
              back={back}
              roomy={!appHidden && appPage?.section === 'Admin'}
            >
              {children}
            </SettingsLayout>
          </WorkspaceGithubContext>
        </GithubConnectionContext>
      </WebhookSettingsContext>
    </McpSettingsContext>
  );
}
