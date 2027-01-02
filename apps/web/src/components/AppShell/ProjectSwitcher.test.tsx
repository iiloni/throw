import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { WebhookQueued } from '@throw/shared';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const surface = vi.hoisted(() => ({ dismiss: undefined as undefined | (() => boolean) }));
vi.mock('@/components/ManagementSurface/ManagementSurface', () => ({
  ManagementSurface: ({
    open,
    title,
    children,
    dismiss,
    actions,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
    dismiss?: () => boolean;
    actions?: ReactNode;
  }) => {
    surface.dismiss = dismiss;
    return (
      open && (
        <section role="dialog" aria-label={title}>
          {actions}
          {children}
        </section>
      )
    );
  },
}));

const workspaces = [
  { id: 'w1', name: 'Personal' },
  { id: 'w2', name: 'Studio' },
];
const projects = [
  { id: 'p1', workspaceId: 'w1', name: 'Kitchen', color: 'amber', icon: null, key: 'KIT' },
  { id: 'p2', workspaceId: 'w1', name: 'Garden', color: 'teal', icon: null, key: null },
];
const shell = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}));
vi.mock('@/components/AppShell/shell', () => ({ useShell: () => shell.value }));
// The pathname the router has resolved, which it sets as the next page commits.
const router = vi.hoisted(() => ({ pathname: '/w/w1/p/p1' }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ resolvedLocation: { pathname: router.pathname } }),
}));

const device = vi.hoisted(() => ({
  accounts: [
    { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' }, token: 'a' },
    { user: { id: 'bob', name: '', email: 'bob@example.com' }, token: 'b' },
  ],
  switchAccount: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({
  getAccounts: () => device.accounts,
  getSignedInUser: () => device.accounts[0]?.user ?? null,
  reorderAccounts: vi.fn(),
}));
vi.mock('@/lib/accounts', () => ({
  switchAccount: device.switchAccount,
  signOutAccount: vi.fn(),
  unsyncedChanges: vi.fn(async () => 0),
}));

const updates = vi.hoisted(() => ({ ready: false }));
vi.mock('@/lib/updateReady', async (actual) => ({
  ...(await actual<typeof import('@/lib/updateReady')>()),
  useUpdateReady: () => updates.ready,
}));

const quiet = vi.hoisted(() => ({
  mode: null as null | {
    quiet: boolean;
    since: string | null;
    saving: boolean;
    usable: boolean;
    toggle: () => void;
  },
  queue: {
    queued: null as WebhookQueued | null,
    loading: false,
    failed: false,
    unsupported: false,
    offline: false,
  },
  reads: [] as [string | undefined, boolean][],
}));
vi.mock('@/lib/webhookQuietMode', async (actual) => ({
  ...(await actual<typeof import('@/lib/webhookQuietMode')>()),
  useWebhookQuietMode: () => quiet.mode,
  useQuietModeQueue: (workspaceId: string | undefined, open: boolean) => {
    quiet.reads.push([workspaceId, open]);
    return quiet.queue;
  },
}));
// The queue's tiles name values from what the device has synced; none is needed here.
vi.mock('@/lib/collections', () => ({
  signedInUserId: () => 'ada',
  useProjects: () => ({ projects: [], isLoading: false }),
  useStatuses: () => ({ statuses: [], isLoading: false }),
  useTasks: () => ({ tasks: [], isLoading: false }),
}));

const unread = vi.hoisted(() => ({ byWorkspace: new Map<string, number>(), supported: true }));
vi.mock('@/lib/compatibility', async (actual) => ({
  ...(await actual<typeof import('@/lib/compatibility')>()),
  useNotificationsSupport: () => unread.supported,
}));
vi.mock('@/lib/notificationsState', () => ({
  useUnreadNotificationCounts: () => ({
    total: 0,
    byWorkspace: unread.byWorkspace,
    byProject: new Map(),
  }),
}));

// A phone with a touch screen, where the switcher lives.
vi.mock('@/lib/media', () => ({ useDesktop: () => false, useMedia: () => true }));
vi.mock('@/lib/theme', () => ({ useThemePreference: () => ['system', vi.fn()] as const }));

import { setSubtasksAsCards } from '@/components/Board/state';
import { ProjectIconImagesContext } from '@/components/ProjectIcon/ProjectIcon';
import { ProjectSwitcher } from './ProjectSwitcher';

function setup(
  overrides: Record<string, unknown> = {},
  iconImages: ReadonlyMap<string, string> = new Map(),
) {
  const actions = {
    selectProject: vi.fn(),
    selectWorkspace: vi.fn(),
    openForm: vi.fn(),
    goBoard: vi.fn(),
    goActivity: vi.fn(),
    showView: vi.fn(),
    goSettings: vi.fn(),
    goProjectSettings: vi.fn(),
    goTrash: vi.fn(),
  };
  shell.value = {
    workspaces,
    projects,
    workspace: workspaces[0],
    project: projects[0],
    crossBoard: false,
    railShort: false,
    settings: false,
    ...actions,
    ...overrides,
  };
  const onClose = vi.fn();
  const switcher = () => (
    <ProjectIconImagesContext value={iconImages}>
      <ProjectSwitcher open onClose={onClose} />
    </ProjectIconImagesContext>
  );
  const view = render(switcher());
  /** The router resolving the next page, inside its view transition. */
  const arrive = (pathname: string) => {
    router.pathname = pathname;
    view.rerender(switcher());
  };
  return { ...actions, onClose, arrive, rerender: () => view.rerender(switcher()) };
}

const button = (name: string) => screen.getByRole('button', { name });

const queuedTask: WebhookQueued = {
  workspaceId: 'w1',
  quiet: true,
  deliveries: 1,
  webhooks: [
    {
      id: 'h1',
      name: 'Agent',
      deliveries: 1,
      retrying: 0,
      moreSubjects: 0,
      subjects: [
        {
          kind: 'task',
          taskId: 't1',
          taskKey: 'KIT-4',
          deliveries: 1,
          comments: 0,
          retrying: 0,
          changeTypes: ['created'],
          created: { statusName: null },
          deleted: false,
          changes: [],
          moreChanges: 0,
        },
      ],
    },
  ],
};

beforeEach(() => {
  unread.byWorkspace = new Map();
  unread.supported = true;
  surface.dismiss = undefined;
  router.pathname = '/w/w1/p/p1';
  updates.ready = false;
  quiet.mode = null;
  quiet.queue = { queued: null, loading: false, failed: false, unsupported: false, offline: false };
  quiet.reads = [];
  setSubtasksAsCards(false);
});

describe('project switcher', () => {
  it('offers quiet mode only while the workspace has a webhook to pause', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Quiet mode' })).toBeNull();
  });

  it('toggles quiet mode from its button, pressed while webhooks are paused', () => {
    const toggle = vi.fn();
    quiet.mode = { quiet: false, since: null, saving: false, usable: true, toggle };
    const { onClose } = setup();
    const control = button('Quiet mode');
    expect(control).toHaveAttribute('aria-pressed', 'false');
    // Nothing waits while it is off, so there is nothing to open.
    expect(screen.queryByRole('button', { name: 'Queued webhooks' })).toBeNull();
    fireEvent.click(screen.getByText('Webhooks sending'));
    expect(toggle).toHaveBeenCalledOnce();
    // It stays open, so the change shows where it was made.
    expect(onClose).not.toHaveBeenCalled();
    cleanup();
    quiet.mode = { quiet: true, since: null, saving: false, usable: true, toggle };
    setup();
    expect(button('Quiet mode')).toHaveAttribute('aria-pressed', 'true');
    expect(button('Quiet mode')).toHaveAttribute('data-color', 'amber');
    expect(screen.getByText('Webhooks paused')).toBeInTheDocument();
  });

  it('keeps quiet mode in view offline, without letting it change', () => {
    const toggle = vi.fn();
    quiet.mode = { quiet: true, since: null, saving: false, usable: false, toggle };
    setup();
    const control = button('Quiet mode');
    expect(control).toBeDisabled();
    expect(control).toHaveAttribute(
      'aria-description',
      'Quiet mode on: webhooks are paused. Reconnect to turn it off.',
    );
    fireEvent.click(control);
    expect(toggle).not.toHaveBeenCalled();
    // What waited when last seen can still be looked at.
    expect(button('Queued webhooks')).toBeEnabled();
  });

  it('opens what quiet mode holds in its own view, and steps back from it', () => {
    quiet.mode = { quiet: true, since: null, saving: false, usable: true, toggle: vi.fn() };
    quiet.queue = { ...quiet.queue, queued: queuedTask };
    const { onClose } = setup();
    // Nothing is read until the view opens, and then each time it does.
    expect(quiet.reads).toEqual([]);
    fireEvent.click(button('Queued webhooks'));
    expect(quiet.reads).toContainEqual(['w1', true]);
    const page = screen.getByRole('dialog', { name: 'Queued webhooks' });
    expect(page).toHaveTextContent('Quiet mode on');
    expect(page).toHaveTextContent('These send when you turn it off.');
    expect(screen.getByRole('region', { name: 'Agent' })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: 'KIT-4' })).toHaveTextContent('Created');

    // Back steps to the projects before it closes the switcher.
    act(() => {
      expect(surface.dismiss?.()).toBe(true);
    });
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
    fireEvent.click(button('Queued webhooks'));
    fireEvent.click(button('Projects'));
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves what quiet mode held once it ends', () => {
    const toggle = vi.fn();
    quiet.mode = { quiet: true, since: null, saving: false, usable: true, toggle };
    quiet.queue = { ...quiet.queue, queued: queuedTask };
    const { rerender } = setup();
    fireEvent.click(button('Queued webhooks'));
    expect(screen.getByRole('dialog', { name: 'Queued webhooks' })).toBeInTheDocument();
    quiet.mode = { ...quiet.mode, quiet: false };
    rerender();
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
  });

  it('falls back to the hint on a server that cannot tell what waits', () => {
    quiet.mode = { quiet: true, since: null, saving: false, usable: true, toggle: vi.fn() };
    quiet.queue = { ...quiet.queue, unsupported: true };
    setup();
    fireEvent.click(button('Queued webhooks'));
    expect(screen.getByRole('dialog', { name: 'Queued webhooks' })).toHaveTextContent(
      'Quiet mode on: webhooks are paused. Turn it off to send what changed.',
    );
  });

  it('marks Settings while an update is waiting', () => {
    updates.ready = true;
    setup();
    const settings = button('Settings');
    expect(settings.querySelector('[data-update-dot]')).not.toBeNull();
    expect(settings).toHaveAttribute('aria-description', 'Update available');
    expect(button('Workspace trash').querySelector('[data-update-dot]')).toBeNull();
  });

  it('leaves Settings unmarked with no update waiting', () => {
    setup();
    const settings = button('Settings');
    expect(settings.querySelector('[data-update-dot]')).toBeNull();
    expect(settings).not.toHaveAttribute('aria-description');
  });

  it('shows the projects as tiles, the open one marked', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
    expect(button('Kitchen')).toHaveAttribute('aria-current', 'page');
    expect(button('Kitchen')).toHaveAttribute('data-color', 'amber');
    expect(button('Garden')).not.toHaveAttribute('aria-current');
    expect(button('All projects')).not.toHaveAttribute('aria-current');
  });

  it('fills a tile’s icon slot with an uploaded icon, and sets a line icon on its squircle', () => {
    const hash = 'a'.repeat(32);
    const missing = 'b'.repeat(32);
    setup(
      {
        projects: [
          { ...projects[0], icon: `custom:${hash}` },
          { ...projects[1], icon: `custom:${missing}` },
          { id: 'p3', workspaceId: 'w1', name: 'Shed', color: 'blue', icon: 'house', key: null },
        ],
      },
      new Map([[hash, 'data:image/png;base64,iVBORw0KGgo=']]),
    );
    const squircle = ['bg-background/55', 'shadow-[inset_0_1px_0_var(--glass-highlight)]'];
    const image = button('Kitchen').querySelector('img[data-project-icon="custom"]')!;
    expect(image).toHaveClass('size-10');
    // The slot drops its squircle only while it holds the image itself.
    expect(image.parentElement).toHaveClass(
      'size-10',
      'has-[>[data-project-icon=custom]]:bg-transparent',
      'has-[>[data-project-icon=custom]]:shadow-none',
    );
    // An image not yet synced stands in the folder, small on the squircle as a line icon is.
    const fallback = button('Garden').querySelector('svg.lucide-folder')!;
    expect(button('Garden').querySelector('img')).toBeNull();
    expect(fallback).toHaveClass('size-5');
    expect(fallback.parentElement).toHaveClass('size-10', ...squircle);
    const bundled = button('Shed').querySelector('svg.lucide-house')!;
    expect(bundled).toHaveClass('size-5');
    expect(bundled.parentElement).toHaveClass('size-10', ...squircle);
  });

  it('switches project, closing as the board arrives, or just closes on the open one', () => {
    const { selectProject, onClose, arrive } = setup();
    fireEvent.click(button('Garden'));
    expect(selectProject).toHaveBeenCalledWith('w1', 'p2');
    // Still open in the outgoing snapshot; the drawer closes over the cross-fade.
    expect(onClose).not.toHaveBeenCalled();
    arrive('/w/w1/p/p2');
    expect(onClose).toHaveBeenCalledOnce();
    // Only the switch that was asked for closes it.
    arrive('/w/w1/p/p1');
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(button('Kitchen'));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(selectProject).toHaveBeenCalledOnce();
  });

  it('opens the cross-project board, a new project and the footer’s pages', () => {
    const { goBoard, openForm, goProjectSettings, goTrash, goSettings, onClose, arrive } = setup();
    fireEvent.click(button('All projects'));
    expect(goBoard).toHaveBeenCalled();
    arrive('/w/w1/board');
    fireEvent.click(button('New project'));
    expect(openForm).toHaveBeenCalledWith({ kind: 'new-project', workspace: workspaces[0] });
    fireEvent.click(button('Project settings'));
    expect(goProjectSettings).toHaveBeenCalledWith(projects[0]);
    fireEvent.click(button('Workspace trash'));
    expect(goTrash).toHaveBeenCalledWith();
    fireEvent.click(button('Settings'));
    expect(goSettings).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(5);
  });

  it('switches a board to its dependency graph and back from the footer', () => {
    const { showView, onClose } = setup({ board: true, view: 'board' });
    fireEvent.click(button('Dependency graph'));
    expect(showView).toHaveBeenCalledWith('graph');
    expect(onClose).toHaveBeenCalledOnce();
    cleanup();
    const shown = setup({ board: true, view: 'graph' });
    fireEvent.click(button('Show the board'));
    expect(shown.showView).toHaveBeenCalledWith('board');
  });

  it('names the footer’s settings briefly, with Settings before the trash', () => {
    setup({ board: true, view: 'board' });
    const footer = button('Settings').parentElement as HTMLElement;
    expect(
      [...footer.querySelectorAll('button')].map(
        (item) => item.getAttribute('aria-label') ?? item.textContent,
      ),
    ).toEqual([
      'Dependency graph',
      'Board settings',
      'Project settings',
      'Settings',
      'Workspace trash',
    ]);
    expect(button('Board settings')).toHaveTextContent(/^Board$/);
    expect(button('Project settings')).toHaveTextContent(/^Project$/);
  });

  it('offers no graph away from a board', () => {
    setup({ board: false });
    expect(screen.queryByRole('button', { name: 'Dependency graph' })).toBeNull();
  });

  it('marks All projects on the cross-project board, without project settings', () => {
    const { goBoard } = setup({ crossBoard: true, project: undefined });
    expect(button('All projects')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'Project settings' })).toBeNull();
    fireEvent.click(button('All projects'));
    expect(goBoard).not.toHaveBeenCalled();
  });

  it('switches, makes and renames workspaces from their own view, which Back leaves', () => {
    const { selectWorkspace, openForm, onClose, arrive } = setup();
    fireEvent.click(button('Workspace: Personal'));
    expect(screen.getByRole('dialog', { name: 'Workspaces' })).toBeInTheDocument();
    expect(button('Personal')).toHaveAttribute('aria-current', 'true');
    fireEvent.click(button('Studio'));
    expect(selectWorkspace).toHaveBeenCalledWith('w2');
    expect(onClose).not.toHaveBeenCalled();
    arrive('/w/w2/p/p9');
    expect(onClose).toHaveBeenCalledOnce();
    fireEvent.click(button('New workspace'));
    expect(openForm).toHaveBeenCalledWith({ kind: 'new-workspace' });
    fireEvent.click(button('Rename workspace'));
    expect(openForm).toHaveBeenCalledWith({ kind: 'edit-workspace', workspace: workspaces[0] });

    let handled = false;
    act(() => {
      handled = surface.dismiss?.() ?? false;
    });
    expect(handled).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
    expect(surface.dismiss?.()).toBe(false);
  });

  it('lists the device’s accounts in their own view, switching by a tap or a swipe', () => {
    const { onClose } = setup();
    const account = button('Account: Ada');
    expect(account).toHaveTextContent('2');
    act(() => {
      fireEvent.pointerDown(account, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
      fireEvent.pointerMove(account, { pointerId: 1, clientX: 0, clientY: 10 });
      fireEvent.pointerUp(account, { pointerId: 1, clientX: 0, clientY: 10 });
      fireEvent.click(account);
    });
    expect(device.switchAccount).toHaveBeenCalledWith('bob');
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();

    device.switchAccount.mockClear();
    fireEvent.click(button('Account: Ada'));
    expect(screen.getByRole('dialog', { name: 'Accounts' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add account' })).toHaveAttribute('href', '/login');
    fireEvent.click(button('bob@example.com'));
    expect(device.switchAccount).toHaveBeenCalledWith('bob');
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      surface.dismiss?.();
    });
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
  });

  it('puts the account and the workspace side by side, either alone across the row', () => {
    setup();
    const account = button('Account: Ada');
    const workspace = button('Workspace: Personal');
    expect(account.parentElement).toBe(workspace.parentElement);
    expect(account).not.toHaveClass('col-span-2');
    expect(workspace).not.toHaveClass('col-span-2');
    cleanup();
    const signedIn = device.accounts;
    device.accounts = [];
    try {
      setup();
      expect(screen.queryByRole('button', { name: /^Account: / })).toBeNull();
      expect(button('Workspace: Personal')).toHaveClass('col-span-2');
    } finally {
      device.accounts = signedIn;
    }
  });

  it('reads from where it stands to where it goes, the tiles only projects', () => {
    quiet.mode = { quiet: false, since: null, saving: false, usable: true, toggle: vi.fn() };
    setup();
    const dialog = screen.getByRole('dialog', { name: 'Projects' });
    // The account, the workspace and quiet mode share one group.
    const context = dialog.querySelector('[data-switcher-context]')!;
    expect(context).toContainElement(button('Account: Ada'));
    expect(context).toContainElement(button('Workspace: Personal'));
    expect(context).toContainElement(button('Quiet mode'));
    // Activity and All projects are the workspace's places, a pair apart from its projects.
    const places = screen.getByRole('navigation', { name: 'Workspace' });
    expect([...places.querySelectorAll('button')].map((item) => item.ariaLabel)).toEqual([
      'Activity',
      'All projects',
    ]);
    expect(places.compareDocumentPosition(button('New project'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    const tiles = screen.getByRole('navigation', { name: 'Projects in this workspace' });
    expect(tiles).not.toContainElement(button('New project'));
    expect([...tiles.querySelectorAll('button')].map((item) => item.ariaLabel)).toEqual(
      projects.map((item) => item.name),
    );
    // Counted over their tiles, beside the way to a new one.
    expect(dialog).toHaveTextContent(`${projects.length} projects`);
  });

  it('opens the board’s settings in place on a board, where a toggle applies at once', () => {
    const { onClose } = setup({ board: true, view: 'board' });
    fireEvent.click(button('Board settings'));
    expect(screen.getByRole('dialog', { name: 'Board settings' })).toBeInTheDocument();
    const cards = screen.getByRole('switch', { name: 'Subtasks as cards' });
    expect(cards).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(cards);
    expect(screen.getByRole('switch', { name: 'Subtasks as cards' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('group', { name: 'Holding a card' })).toBeInTheDocument();
    // Desktop's column settings and the theme stay away.
    expect(screen.queryByRole('switch', { name: 'Column backgrounds' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Theme' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      surface.dismiss?.();
    });
    expect(screen.getByRole('dialog', { name: 'Projects' })).toBeInTheDocument();
  });

  it('leaves the status columns’ settings off the cross-project board’s', () => {
    setup({ board: true, view: 'board', crossBoard: true, project: undefined });
    fireEvent.click(button('Board settings'));
    expect(screen.getByRole('switch', { name: 'Subtasks as cards' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Holding a card' })).toBeNull();
  });

  it('offers board settings only on a board', () => {
    setup({ board: false });
    expect(screen.queryByRole('button', { name: 'Board settings' })).toBeNull();
  });

  it('goes to Activity from its place beside All projects, counting the workspace’s unread tasks', () => {
    unread.byWorkspace = new Map([['w1', 3]]);
    const { goActivity, arrive, onClose } = setup();
    const activity = button('Activity');
    expect(activity).toHaveAttribute('aria-description', '3 tasks with unread activity');
    expect(activity).toHaveTextContent('3');
    fireEvent.click(activity);
    expect(goActivity).toHaveBeenCalled();
    arrive('/w/w1/activity');
    expect(onClose).toHaveBeenCalled();
  });

  it('counts nothing while the server has no notifications, though rows are kept', () => {
    unread.byWorkspace = new Map([['w1', 3]]);
    unread.supported = false;
    setup();
    const activity = button('Activity');
    expect(activity).not.toHaveAttribute('aria-description');
    expect(activity.querySelector('[data-unread-count]')).toBeNull();
  });

  it('marks Activity while it is open, and no project with it', () => {
    unread.byWorkspace = new Map([['w1', 2]]);
    const { goActivity } = setup({ activity: true });
    const activity = button('Activity');
    expect(activity).toHaveAttribute('aria-current', 'page');
    expect(activity.querySelector('[data-unread-count]')).toBeNull();
    expect(button('Kitchen')).not.toHaveAttribute('aria-current');
    fireEvent.click(activity);
    expect(goActivity).not.toHaveBeenCalled();
  });
});
