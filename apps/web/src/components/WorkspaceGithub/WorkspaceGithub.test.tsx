import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { GithubRepositoryConnection, Project } from '@throw/shared';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { useWorkspaceGithub, WorkspaceGithubContext } from '@/lib/githubSettings';
import { WorkspaceGithubSettings } from './WorkspaceGithub';

const api = vi.hoisted(() => ({
  githubRepositories: vi.fn(),
  createGithubRepository: vi.fn(),
  updateGithubRepository: vi.fn(),
  deleteGithubRepository: vi.fn(),
  rotateGithubRepositorySecret: vi.fn(),
  rotateGithubRepositoryUrl: vi.fn(),
}));
vi.mock('@/lib/api', () => ({
  api,
  ApiError: class extends Error {
    constructor(
      readonly status: number,
      message = '',
    ) {
      super(message);
    }
  },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="/" className={className}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/haptics', () => ({
  haptics: { success: vi.fn(), warning: vi.fn(), selection: vi.fn(), toggle: vi.fn() },
}));
vi.mock('@/components/ManagementSurface/ManagementSurface', () => ({
  ManagementSurface: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
  }) =>
    open && (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ),
}));

const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const throwProject = '019a0000-0000-7000-8000-00000000000b';
const catchProject = '019a0000-0000-7000-8000-00000000000c';
const projects = [
  { id: throwProject, workspaceId, name: 'Throw', color: 'teal', icon: null },
  { id: catchProject, workspaceId, name: 'Catch', color: 'blue', icon: null },
] as unknown as Project[];

const repository: GithubRepositoryConnection = {
  id: '019a0000-0000-7000-8000-0000000000d1',
  workspaceId,
  repository: 'iiloni/throw',
  authMode: 'webhook',
  enabled: true,
  hasToken: false,
  webhookUrl: 'https://throw.example.com/api/integrations/github/webhooks/token',
  createdAt: '2026-11-26T10:00:00.000Z',
  lastDelivery: {
    at: '2026-11-26T10:05:00.000Z',
    id: null,
    event: 'ping',
    status: 'ok',
    detail: null,
  },
  projectIds: [throwProject, catchProject],
};

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

function Page() {
  const workspace = useWorkspaceGithub(workspaceId);
  return (
    <WorkspaceGithubContext value={workspace}>
      <WorkspaceGithubSettings projects={projects} />
    </WorkspaceGithubContext>
  );
}

test('lists each repository with its access, last delivery and the projects that follow it', async () => {
  api.githubRepositories.mockResolvedValue({ connections: [repository] });
  render(<Page />);
  const section = within(await screen.findByRole('region', { name: 'iiloni/throw' }));
  expect(section.getByText('Webhook only')).toBeInTheDocument();
  expect(section.getByTestId('github-last-delivery')).toHaveTextContent(/Received\s*ping/);
  const followers = within(section.getByTestId('github-followers'));
  expect(followers.getByRole('link', { name: 'Throw' })).toBeInTheDocument();
  expect(followers.getByRole('link', { name: 'Catch' })).toBeInTheDocument();
  expect(
    section.getByRole('switch', { name: 'Receive deliveries from iiloni/throw' }),
  ).toBeChecked();
});

test('says an older server has no workspace repositories', async () => {
  const { ApiError } = await import('@/lib/api');
  api.githubRepositories.mockRejectedValue(new ApiError(404, 'Not found'));
  render(<Page />);
  expect(
    await screen.findByText('Workspace repositories need a newer Throw server'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Connect a repository/ })).not.toBeInTheDocument();
});

test('connects a repository for the projects chosen and shows its secret once', async () => {
  api.githubRepositories.mockResolvedValue({ connections: [] });
  const made = { ...repository, repository: 'iiloni/catch', projectIds: [catchProject] };
  api.createGithubRepository.mockResolvedValue({ secret: 'throw_ghsec_once', connection: made });
  render(<Page />);
  expect(await screen.findByText('No repositories yet')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Connect a repository/ }));
  const dialog = within(screen.getByRole('dialog', { name: 'Connect a repository' }));
  fireEvent.change(dialog.getByLabelText('Repository'), { target: { value: 'iiloni/catch' } });
  fireEvent.click(dialog.getByRole('checkbox', { name: 'Catch' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Connect repository' }));
  const setup = await screen.findByRole('dialog', { name: 'Add the webhook on GitHub' });
  expect(api.createGithubRepository).toHaveBeenCalledWith(workspaceId, {
    repository: 'iiloni/catch',
    authMode: 'webhook',
    projectIds: [catchProject],
  });
  expect(within(setup).getByLabelText('Secret')).toHaveValue('throw_ghsec_once');
  fireEvent.click(within(setup).getByRole('button', { name: 'Done' }));
  expect(screen.queryByLabelText('Secret')).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'iiloni/catch' })).toBeInTheDocument();
});

test('refuses a repository the workspace already connects', async () => {
  api.githubRepositories.mockResolvedValue({ connections: [repository] });
  render(<Page />);
  fireEvent.click(await screen.findByRole('button', { name: /Connect a repository/ }));
  const dialog = within(screen.getByRole('dialog', { name: 'Connect a repository' }));
  fireEvent.change(dialog.getByLabelText('Repository'), {
    target: { value: 'https://github.com/IIloni/Throw' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Connect repository' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'The workspace already connects iiloni/throw.',
  );
  expect(api.createGithubRepository).not.toHaveBeenCalled();
});

test('deleting a repository warns which projects follow it', async () => {
  api.githubRepositories.mockResolvedValue({ connections: [repository] });
  api.deleteGithubRepository.mockResolvedValue(new Response(null, { status: 204 }));
  render(<Page />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete repository' }));
  const confirm = within(screen.getByRole('dialog', { name: 'Delete iiloni/throw?' }));
  expect(confirm.getByText(/Throw and Catch follow it and will stop following it/)).toBeVisible();
  fireEvent.click(confirm.getByRole('button', { name: 'Delete' }));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: 'iiloni/throw' })).not.toBeInTheDocument(),
  );
  expect(api.deleteGithubRepository).toHaveBeenCalledWith(workspaceId, repository.id);
});

test('edits a shared repository, saying the change reaches every project', async () => {
  api.githubRepositories.mockResolvedValue({ connections: [repository] });
  api.updateGithubRepository.mockResolvedValue({
    connection: { ...repository, authMode: 'token', hasToken: true },
  });
  render(<Page />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit iiloni/throw' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit iiloni/throw' }));
  expect(
    dialog.getByText(/Changes here also apply to other projects following this repository/),
  ).toBeInTheDocument();
  fireEvent.click(dialog.getByLabelText(/Webhook and access token/));
  fireEvent.change(dialog.getByLabelText('Personal access token'), {
    target: { value: 'github_pat_11AAAAAAA0123456789abcdef' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateGithubRepository).toHaveBeenCalledWith(workspaceId, repository.id, {
      authMode: 'token',
      token: 'github_pat_11AAAAAAA0123456789abcdef',
    }),
  );
  expect(await screen.findByText('Webhook and access token')).toBeInTheDocument();
});

test('moves the webhook to a new URL', async () => {
  const webhookUrl = `${repository.webhookUrl}-new`;
  api.githubRepositories.mockResolvedValue({ connections: [repository] });
  api.rotateGithubRepositoryUrl.mockResolvedValue({ connection: { ...repository, webhookUrl } });
  render(<Page />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show webhook of iiloni/throw' }));
  expect(screen.getByLabelText('Payload URL')).toHaveValue(repository.webhookUrl);
  fireEvent.click(screen.getByRole('button', { name: 'New URL' }));
  fireEvent.click(screen.getByRole('button', { name: 'Make new URL' }));
  await waitFor(() => expect(screen.getByLabelText('Payload URL')).toHaveValue(webhookUrl));
});
