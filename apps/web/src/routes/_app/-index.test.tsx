import { render, screen } from '@testing-library/react';
import { type ComponentType, Suspense } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({
  current: {} as {
    remembered: { workspaceId: string | null; projects: Record<string, string> };
    workspace?: { id: string };
    awaitingWorkspaces: boolean;
  },
}));
const router = vi.hoisted(() => ({ navigate: vi.fn(), pathname: '/', isLoading: false }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  // The router plugin splits the route's component off, behind `lazyRouteComponent`.
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options }),
  useNavigate: () => router.navigate,
  useRouterState: ({ select }: { select: (state: object) => unknown }) =>
    select({ location: { pathname: router.pathname }, isLoading: router.isLoading }),
}));
vi.mock('@/components/AppShell/shell', () => ({ useShell: () => shell.current }));
const local = vi.hoisted(() => ({ ready: true }));
vi.mock('@/lib/collections', () => ({ useLocalRowsReady: () => local.ready }));
vi.mock('@/lib/launchScreen', () => ({ useLaunchScreenReady: () => {} }));

const { Route } = await import('./index');
const Page = (
  Route as unknown as { options: { component: ComponentType & { preload?: () => Promise<void> } } }
).options.component;
// Loads the split-off component up front, which takes longer than a test's default wait.
await Page.preload?.();

/** Renders the home page, through the Suspense its split-off component may still need. */
async function renderHome() {
  render(
    <Suspense>
      <Page />
    </Suspense>,
  );
  await screen.findByText(/Loading|Create a workspace/);
}

beforeEach(() => {
  router.navigate.mockReset();
  router.pathname = '/';
  router.isLoading = false;
  local.ready = true;
});

it('opens the remembered board straight away, before any rows are in', async () => {
  shell.current = {
    remembered: { workspaceId: 'home', projects: { home: 'kitchen', work: 'launch' } },
    awaitingWorkspaces: true,
  };
  local.ready = false;
  await renderHome();
  expect(router.navigate).toHaveBeenCalledTimes(1);
  expect(router.navigate).toHaveBeenCalledWith({
    to: '/w/$workspaceId/p/$projectId',
    params: { workspaceId: 'home', projectId: 'kitchen' },
    search: { view: 'board' },
    replace: true,
  });
});

it('opens the workspace to choose its project when none is remembered', async () => {
  shell.current = {
    remembered: { workspaceId: 'home', projects: { work: 'launch' } },
    awaitingWorkspaces: true,
  };
  await renderHome();
  expect(router.navigate).toHaveBeenCalledWith({
    to: '/w/$workspaceId',
    params: { workspaceId: 'home' },
    replace: true,
  });
});

it('opens the first workspace when nothing is remembered', async () => {
  shell.current = {
    remembered: { workspaceId: null, projects: {} },
    workspace: { id: 'first' },
    awaitingWorkspaces: false,
  };
  await renderHome();
  expect(router.navigate).toHaveBeenCalledWith({
    to: '/w/$workspaceId',
    params: { workspaceId: 'first' },
    replace: true,
  });
});

it('waits while a navigation is under way', async () => {
  shell.current = {
    remembered: { workspaceId: 'home', projects: { home: 'kitchen' } },
    awaitingWorkspaces: true,
  };
  router.isLoading = true;
  await renderHome();
  expect(router.navigate).not.toHaveBeenCalled();
});
