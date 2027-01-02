import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { NotificationSettingsResponse, Project, Workspace } from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivitySettings } from './ActivitySettings';

const fake = vi.hoisted(() => ({
  settings: null as unknown as NotificationSettingsResponse,
  listeners: new Set<() => void>(),
  update: vi.fn(),
  mute: vi.fn(),
  workspaces: [] as Workspace[],
  projects: [] as Project[],
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/haptics', () => ({ haptics: { toggle: vi.fn(), selection: vi.fn() } }));
vi.mock('@/lib/collections', () => ({
  useWorkspaces: () => ({ workspaces: fake.workspaces, isLoading: false }),
  useProjects: () => ({ projects: fake.projects, isLoading: false }),
}));
vi.mock('@/lib/notificationSettings', async () => {
  const { useSyncExternalStore } = await import('react');
  const set = (next: NotificationSettingsResponse) => {
    fake.settings = next;
    for (const listener of fake.listeners) listener();
  };
  return {
    useNotificationSettings: () =>
      useSyncExternalStore(
        (listener) => {
          fake.listeners.add(listener);
          return () => fake.listeners.delete(listener);
        },
        () => fake.settings,
      ),
    updateNotificationSettings: (patch: Partial<NotificationSettingsResponse>) => {
      fake.update(patch);
      set({ ...fake.settings, ...patch });
      return fake.update.mock.results.at(-1)?.value ?? Promise.resolve();
    },
    setProjectMuted: (projectId: string, muted: boolean) => {
      fake.mute(projectId, muted);
      set({
        ...fake.settings,
        mutedProjectIds: muted
          ? [...fake.settings.mutedProjectIds, projectId]
          : fake.settings.mutedProjectIds.filter((id) => id !== projectId),
      });
      return fake.mute.mock.results.at(-1)?.value ?? Promise.resolve();
    },
  };
});

const workspace = (id: string, name: string, position: string) =>
  ({ id, name, position }) as Workspace;
const project = (id: string, workspaceId: string, name: string, position: string) =>
  ({
    id,
    workspaceId,
    name,
    position,
    color: 'teal',
    icon: null,
    deletedAt: null,
  }) as Project;

beforeEach(() => {
  fake.settings = {
    mentionsAndReplies: true,
    comments: true,
    statusChanges: true,
    newTasks: false,
    pushMode: 'off',
    markCommentsReadOnNotificationRead: false,
    mutedProjectIds: ['p-2'],
  };
  fake.listeners.clear();
  fake.update.mockReset();
  fake.mute.mockReset();
  toast.error.mockReset();
  fake.workspaces = [workspace('w-1', 'Personal', 'a0')];
  fake.projects = [
    project('p-2', 'w-1', 'Garden', 'a1'),
    project('p-1', 'w-1', 'Throw', 'a0'),
    { ...project('p-3', 'w-1', 'Old', 'a2'), deletedAt: '2026-12-01T00:00:00.000Z' },
  ];
});

describe('ActivitySettings', () => {
  it('shows the four kinds of activity, new tasks off by default', () => {
    render(<ActivitySettings />);
    expect(screen.getByRole('switch', { name: 'Mentions and replies' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'New comments' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Status changes' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'New tasks' })).not.toBeChecked();
  });

  it('turns a kind of activity on or off for the account', () => {
    render(<ActivitySettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'New tasks' }));
    expect(fake.update).toHaveBeenLastCalledWith({ newTasks: true });
    expect(screen.getByRole('switch', { name: 'New tasks' })).toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Status changes' }));
    expect(fake.update).toHaveBeenLastCalledWith({ statusChanges: false });
    expect(screen.getByRole('switch', { name: 'Status changes' })).not.toBeChecked();
  });

  it('lists the workspace’s projects in order, outside the trash, muted ones off', () => {
    render(<ActivitySettings />);
    const section = screen.getByRole('region', { name: 'Projects' });
    expect(
      within(section)
        .getAllByRole('switch')
        .map((toggle) => toggle.getAttribute('aria-label')),
    ).toEqual(['Activity from Throw', 'Activity from Garden']);
    expect(within(section).getByRole('switch', { name: 'Activity from Throw' })).toBeChecked();
    expect(within(section).getByRole('switch', { name: 'Activity from Garden' })).not.toBeChecked();
  });

  it('mutes and unmutes a project', () => {
    render(<ActivitySettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'Activity from Throw' }));
    expect(fake.mute).toHaveBeenLastCalledWith('p-1', true);
    expect(screen.getByRole('switch', { name: 'Activity from Throw' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Activity from Garden' }));
    expect(fake.mute).toHaveBeenLastCalledWith('p-2', false);
    expect(screen.getByRole('switch', { name: 'Activity from Garden' })).toBeChecked();
  });

  it('names each workspace when there are several', () => {
    fake.workspaces = [workspace('w-2', 'Work', 'a1'), workspace('w-1', 'Personal', 'a0')];
    fake.projects = [...fake.projects, project('p-4', 'w-2', 'Launch', 'a0')];
    render(<ActivitySettings />);
    expect(
      screen
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent)
        .filter((title) => title?.startsWith('Projects')),
    ).toEqual(['Projects in Personal', 'Projects in Work']);
  });

  it('reads comments with notifications only once the user turns it on', () => {
    render(<ActivitySettings />);
    const toggle = screen.getByRole('switch', { name: 'Also mark comments read' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(fake.update).toHaveBeenLastCalledWith({ markCommentsReadOnNotificationRead: true });
    expect(toggle).toBeChecked();
  });

  it('says so when a change cannot be saved', async () => {
    fake.update.mockReturnValueOnce(Promise.reject(new Error('Server unreachable')));
    render(<ActivitySettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'New comments' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not save change', {
        description: 'Check your connection and try again.',
      }),
    );
  });

  it('offers no push choice where the browser cannot take Web Push, or in the Android app', () => {
    const { rerender } = render(<ActivitySettings />);
    expect(screen.queryByRole('group', { name: 'Push notifications for activity' })).toBeNull();
    rerender(<ActivitySettings browserPush="unsupported" />);
    expect(screen.queryByRole('group', { name: 'Push notifications for activity' })).toBeNull();
  });

  it('chooses which activity rings as Web Push, off by default', () => {
    render(<ActivitySettings browserPush="on" />);
    const modes = screen.getByRole('group', { name: 'Push notifications for activity' });
    const mode = (name: string) => within(modes).getByRole('button', { name });
    expect(mode('Off')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Activity stays in the app only.')).toBeInTheDocument();
    fireEvent.click(mode('Mentions'));
    expect(fake.update).toHaveBeenLastCalledWith({ pushMode: 'mentions' });
    expect(mode('Mentions')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Notify on mentions and replies/)).toBeInTheDocument();
    expect(screen.getByText(/including this one/)).toBeInTheDocument();
    fireEvent.click(mode('All'));
    expect(fake.update).toHaveBeenLastCalledWith({ pushMode: 'all' });
    expect(screen.getByText(/all activity enabled above/)).toBeInTheDocument();
  });

  it('says when this browser would not ring for the chosen activity yet, and why', () => {
    fake.settings = { ...fake.settings, pushMode: 'all' };
    const { rerender } = render(<ActivitySettings browserPush="off" />);
    expect(
      screen.getByText(/Turn on notifications above to receive them in this browser/),
    ).toBeInTheDocument();
    rerender(<ActivitySettings browserPush="blocked" />);
    expect(
      screen.getByText(/Blocked in this browser; sent only to your other browsers/),
    ).toBeVisible();
    expect(screen.queryByText(/Turn on notifications above/)).toBeNull();
    rerender(<ActivitySettings browserPush="needs-install" />);
    expect(screen.getByText(/Add Throw to your Home Screen/)).toBeInTheDocument();
  });

  it('says Mentions rings for nothing while mentions and replies are turned off', () => {
    fake.settings = { ...fake.settings, pushMode: 'mentions', mentionsAndReplies: false };
    render(<ActivitySettings browserPush="on" />);
    expect(
      screen.getByText(/Turn on Mentions and replies above to receive push notifications/),
    ).toBeInTheDocument();
  });

  it('says so when the push choice cannot be saved', async () => {
    fake.update.mockReturnValueOnce(Promise.reject(new Error('Server unreachable')));
    render(<ActivitySettings browserPush="blocked" />);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  });
});
