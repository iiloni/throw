import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  type GithubConnection,
  type GithubRepositoryConnection,
  type GithubStatusRules,
  NO_GITHUB_STATUS_RULES,
  type Project,
  type Status,
} from '@throw/shared';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  GithubConnectionContext,
  useGithubConnection,
  useWorkspaceGithub,
  WorkspaceGithubContext,
} from '@/lib/githubSettings';
import { GithubConnectionSettings } from './GithubConnection';

const api = vi.hoisted(() => ({
  githubConnection: vi.fn(),
  createGithubConnection: vi.fn(),
  updateGithubConnection: vi.fn(),
  deleteGithubConnection: vi.fn(),
  rotateGithubSecret: vi.fn(),
  rotateGithubUrl: vi.fn(),
  backfillGithub: vi.fn(),
  bindGithubRepository: vi.fn(),
  unbindGithubRepository: vi.fn(),
  updateGithubStatusRules: vi.fn(),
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
      readonly staleToken = false,
      readonly retryAfter?: number,
    ) {
      super(message);
    }
  },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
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

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  layout({ desktop: true });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

function layout({ desktop }: { desktop: boolean }) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('width') ? desktop : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const projectId = '019a0000-0000-7000-8000-00000000000b';
const otherId = '019a0000-0000-7000-8000-00000000000c';
const throwId = '019a0000-0000-7000-8000-0000000000d1';
const catchId = '019a0000-0000-7000-8000-0000000000d2';
const project = { id: projectId, workspaceId };
const projects = [
  { id: projectId, workspaceId, name: 'Throw' },
  { id: otherId, workspaceId, name: 'Catch' },
] as Project[];

type Bound = GithubConnection & { id: string };
const connection: Bound = {
  id: throwId,
  projectId,
  workspaceId,
  repository: 'iiloni/throw',
  authMode: 'webhook',
  enabled: true,
  hasToken: false,
  webhookUrl: 'https://throw.example.com/api/integrations/github/webhooks/token',
  createdAt: '2026-11-26T10:00:00.000Z',
  lastDelivery: null,
  statusRules: NO_GITHUB_STATUS_RULES,
  canBackfill: false,
};
const second: Bound = {
  ...connection,
  id: catchId,
  repository: 'iiloni/catch',
  webhookUrl: `${connection.webhookUrl}-catch`,
};
const repository = (
  bound: Bound,
  projectIds: string[] = [projectId],
): GithubRepositoryConnection => ({
  id: bound.id,
  workspaceId,
  repository: bound.repository,
  authMode: bound.authMode,
  enabled: bound.enabled,
  hasToken: bound.hasToken,
  webhookUrl: bound.webhookUrl,
  createdAt: bound.createdAt,
  lastDelivery: bound.lastDelivery,
  projectIds,
});

/** A server's answer for the project: every repository it follows and its rules. */
const view = (connections: Bound[], rules: Partial<GithubStatusRules> = {}) => {
  const statusRules = { ...NO_GITHUB_STATUS_RULES, ...rules };
  const listed = connections.map((item) => ({ ...item, statusRules }));
  return { connection: listed[0] ?? null, connections: listed, statusRules };
};

const status = (
  id: string,
  name: string,
  category: Status['category'],
  position = 'a0',
): Status => ({
  id: `019a0000-0000-7000-8000-0000000000${id}`,
  workspaceId,
  projectId,
  name,
  category,
  position,
  isDefault: true,
});
const statuses: Status[] = [
  status('c1', 'Backlog', 'backlog'),
  status('c2', 'In progress', 'active'),
  status('c3', 'In review', 'active', 'a1'),
  status('c4', 'Done', 'done'),
];
const [, inProgress, inReview, done] = statuses as [Status, Status, Status, Status];

function Settings({
  visible = true,
  ruleStatuses = statuses,
}: {
  visible?: boolean;
  ruleStatuses?: Status[] | null;
}) {
  const settings = useGithubConnection(project);
  const workspace = useWorkspaceGithub(workspaceId);
  return (
    <WorkspaceGithubContext value={workspace}>
      <GithubConnectionContext value={settings}>
        {visible && (
          <GithubConnectionSettings project={project} projects={projects} statuses={ruleStatuses} />
        )}
      </GithubConnectionContext>
    </WorkspaceGithubContext>
  );
}

/** The server answers the project with `connections` and the workspace with `repositories`. */
function serve(connections: Bound[], repositories = connections.map((item) => repository(item))) {
  api.githubConnection.mockResolvedValue(view(connections));
  api.githubRepositories.mockResolvedValue({ connections: repositories });
}

const section = (name: string) => within(screen.getByRole('region', { name }));

test('says an older server has no GitHub integration, offering nothing', async () => {
  const { ApiError } = await import('@/lib/api');
  api.githubConnection.mockRejectedValue(new ApiError(404, 'Not found'));
  api.githubRepositories.mockRejectedValue(new ApiError(404, 'Not found'));
  render(<Settings />);
  expect(await screen.findByText('GitHub needs a newer Throw server')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Connect repository' })).not.toBeInTheDocument();
});

test('connects a new repository, follows it and shows the URL and secret once', async () => {
  serve([], []);
  let finish!: () => void;
  api.createGithubRepository.mockReturnValue(
    new Promise((resolve) => {
      finish = () => {
        serve([connection]);
        resolve({ secret: 'throw_ghsec_once', connection: repository(connection) });
      };
    }),
  );
  const page = render(<Settings />);
  fireEvent.change(await screen.findByLabelText('Repository'), {
    target: { value: 'https://github.com/iiloni/throw.git' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect repository' }));
  page.rerender(<Settings visible={false} />);
  await act(async () => finish());
  page.rerender(<Settings />);
  const dialog = await screen.findByRole('dialog', { name: 'Add the webhook on GitHub' });
  expect(api.createGithubRepository).toHaveBeenCalledWith(workspaceId, {
    repository: 'iiloni/throw',
    authMode: 'webhook',
    projectIds: [projectId],
  });
  expect(screen.getByLabelText('Secret')).toHaveValue('throw_ghsec_once');
  expect(within(dialog).getByLabelText('Payload URL')).toHaveValue(connection.webhookUrl);
  expect(within(dialog).getByLabelText('Content type')).toHaveValue('application/json');
  expect(within(dialog).getByRole('link', { name: /Add webhook on GitHub/ })).toHaveAttribute(
    'href',
    'https://github.com/iiloni/throw/settings/hooks/new',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.queryByLabelText('Secret')).not.toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'iiloni/throw' })).toBeInTheDocument();
});

test('keeps the new secret when the project cannot be read back after connecting', async () => {
  serve([], []);
  api.createGithubRepository.mockImplementation(async () => {
    api.githubConnection.mockRejectedValueOnce(new Error('offline'));
    api.githubConnection.mockResolvedValue(view([connection]));
    return { secret: 'throw_ghsec_once', connection: repository(connection) };
  });
  render(<Settings />);
  fireEvent.change(await screen.findByLabelText('Repository'), {
    target: { value: 'iiloni/throw' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect repository' }));
  await screen.findByRole('dialog', { name: 'Add the webhook on GitHub' });
  expect(screen.getByLabelText('Secret')).toHaveValue('throw_ghsec_once');
  expect(await screen.findByRole('heading', { name: 'iiloni/throw' })).toBeInTheDocument();
});

test('waits for the workspace’s repositories before offering a new one, and retries them', async () => {
  const { ApiError } = await import('@/lib/api');
  api.githubConnection.mockResolvedValue(view([]));
  api.githubRepositories.mockRejectedValueOnce(new ApiError(500, 'Down'));
  api.githubRepositories.mockResolvedValue({ connections: [repository(second, [otherId])] });
  render(<Settings />);
  expect(await screen.findByText('Could not load the workspace’s repositories')).toBeVisible();
  expect(screen.queryByLabelText('Repository')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Follow iiloni/catch' })).toBeInTheDocument();
});

test('on an older server, connects through the project and follows one repository', async () => {
  const { id: _, ...legacy } = connection;
  api.githubConnection.mockResolvedValueOnce({ connection: null });
  api.githubRepositories.mockResolvedValue({ connections: [] });
  api.createGithubConnection.mockResolvedValue({ secret: 'throw_ghsec_old', connection: legacy });
  render(<Settings />);
  fireEvent.change(await screen.findByLabelText('Repository'), {
    target: { value: 'iiloni/throw' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Connect repository' }));
  await screen.findByRole('dialog', { name: 'Add the webhook on GitHub' });
  expect(api.createGithubConnection).toHaveBeenCalledWith(projectId, {
    repository: 'iiloni/throw',
    authMode: 'webhook',
  });
  expect(api.createGithubRepository).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  // One repository is all an older server keeps, so there is nothing more to add.
  expect(screen.queryByText('Connect a new repository')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Disconnect GitHub' })).toBeInTheDocument();
});

test('asks for a token only in token mode, and checks the repository first', async () => {
  serve([], []);
  render(<Settings />);
  await screen.findByLabelText('Repository');
  expect(screen.queryByLabelText('Personal access token')).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(/Webhook and access token/));
  const token = screen.getByLabelText('Personal access token');
  expect(token).toHaveAttribute('type', 'password');
  fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'not a repo' } });
  fireEvent.submit(token.closest('form')!);
  expect(await screen.findByRole('alert')).toHaveTextContent('owner/name');
  expect(api.createGithubRepository).not.toHaveBeenCalled();
});

test('follows a repository the workspace connects in one tap, with no access to choose', async () => {
  serve([], [repository(second, [otherId])]);
  api.bindGithubRepository.mockResolvedValue(view([second]));
  render(<Settings />);
  const follow = await screen.findByRole('button', { name: 'Follow iiloni/catch' });
  const offered = section('Follow a repository');
  expect(offered.getByText(/Webhook only · Followed by Catch/)).toBeInTheDocument();
  // Picking an existing repository is apart from connecting a new one.
  expect(screen.queryByLabelText(/Webhook and access token/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Repository')).not.toBeInTheDocument();
  fireEvent.click(follow);
  expect(await screen.findByRole('heading', { name: 'iiloni/catch' })).toBeInTheDocument();
  expect(api.bindGithubRepository).toHaveBeenCalledWith(projectId, catchId);
  // The workspace's list is read again, for who follows what.
  await waitFor(() => expect(api.githubRepositories).toHaveBeenCalledTimes(2));
});

test('connects another repository apart from those the workspace has, and refuses theirs', async () => {
  serve([connection], [repository(connection), repository(second, [otherId])]);
  render(<Settings />);
  await screen.findByRole('button', { name: 'Follow iiloni/catch' });
  fireEvent.click(screen.getByRole('button', { name: 'Connect a new repository' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Connect a new repository' }));
  fireEvent.change(dialog.getByLabelText('Repository'), { target: { value: 'IIloni/Catch' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Connect and follow' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'The workspace already connects iiloni/catch. Follow it from the list instead.',
  );
  fireEvent.change(dialog.getByLabelText('Repository'), { target: { value: 'iiloni/throw' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Connect and follow' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'This project already follows iiloni/throw.',
  );
  expect(api.createGithubRepository).not.toHaveBeenCalled();
});

test('lists each repository it follows, who else follows it, and stops following one', async () => {
  serve([connection, second], [repository(connection, [projectId, otherId]), repository(second)]);
  api.unbindGithubRepository.mockResolvedValue(view([connection]));
  render(<Settings />);
  const throwSection = await screen.findByRole('region', { name: 'iiloni/throw' });
  expect(within(throwSection).getByText('Also followed by Catch.')).toBeInTheDocument();
  const catchSection = section('iiloni/catch');
  expect(catchSection.queryByText(/Also followed by/)).not.toBeInTheDocument();
  fireEvent.click(catchSection.getByRole('button', { name: 'Stop following' }));
  const confirm = within(screen.getByRole('dialog', { name: 'Stop following iiloni/catch?' }));
  expect(confirm.getByText(/stays connected to the workspace/)).toBeInTheDocument();
  fireEvent.click(confirm.getByRole('button', { name: 'Stop following' }));
  await waitFor(() =>
    expect(screen.queryByRole('heading', { name: 'iiloni/catch' })).not.toBeInTheDocument(),
  );
  expect(api.unbindGithubRepository).toHaveBeenCalledWith(projectId, catchId);
});

test('shows a repository and its last delivery, never a secret or token', async () => {
  serve([
    {
      ...connection,
      authMode: 'token',
      hasToken: true,
      lastDelivery: {
        at: '2026-11-26T10:05:00.000Z',
        id: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
        event: 'push',
        status: 'error',
        detail: 'The delivery is for iiloni/catch, not iiloni/throw.',
      },
    },
  ]);
  render(<Settings />);
  const repo = within(await screen.findByRole('region', { name: 'iiloni/throw' }));
  expect(repo.getByText('Webhook and access token')).toBeInTheDocument();
  expect(repo.getByTestId('github-last-delivery')).toHaveTextContent(/Refused\s*push/);
  expect(repo.getByText(/not iiloni\/throw/)).toBeInTheDocument();
  expect(screen.queryByLabelText('Secret')).not.toBeInTheDocument();
  fireEvent.click(repo.getByRole('button', { name: 'Show webhook of iiloni/throw' }));
  expect(screen.getByLabelText('Payload URL')).toHaveValue(connection.webhookUrl);
  fireEvent.click(repo.getByRole('button', { name: 'Check for new deliveries' }));
  await waitFor(() => expect(api.githubConnection).toHaveBeenCalledTimes(2));
});

test('rotates the secret after confirming and reveals the new one', async () => {
  serve([connection]);
  api.rotateGithubRepositorySecret.mockResolvedValue({
    secret: 'throw_ghsec_new',
    connection: repository(connection),
  });
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show webhook of iiloni/throw' }));
  fireEvent.click(screen.getByRole('button', { name: 'New secret' }));
  fireEvent.click(screen.getByRole('button', { name: 'Make new secret' }));
  await screen.findByRole('dialog', { name: 'Copy the new secret' });
  expect(screen.getByLabelText('Secret')).toHaveValue('throw_ghsec_new');
  expect(api.rotateGithubRepositorySecret).toHaveBeenCalledWith(workspaceId, throwId);
});

test('turns deliveries off for every project that follows it', async () => {
  serve([connection]);
  api.updateGithubRepository.mockResolvedValue({
    connection: repository({ ...connection, enabled: false }),
  });
  render(<Settings />);
  fireEvent.click(
    await screen.findByRole('switch', { name: 'Receive deliveries from iiloni/throw' }),
  );
  await waitFor(() =>
    expect(api.updateGithubRepository).toHaveBeenCalledWith(workspaceId, throwId, {
      enabled: false,
    }),
  );
  expect(await screen.findByText('Off: deliveries are recorded and ignored.')).toBeInTheDocument();
});

test('edits the repository, and leaving token mode says the token is deleted', async () => {
  serve([{ ...connection, authMode: 'token', hasToken: true }]);
  api.updateGithubRepository.mockResolvedValue({ connection: repository(connection) });
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit iiloni/throw' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit iiloni/throw' }));
  expect(dialog.getByLabelText('Replace access token')).toHaveValue('');
  fireEvent.click(dialog.getByLabelText(/Webhook only/));
  expect(dialog.getByText('Saving deletes the stored access token.')).toBeInTheDocument();
  fireEvent.change(dialog.getByLabelText('Repository'), { target: { value: 'iiloni/website' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateGithubRepository).toHaveBeenCalledWith(workspaceId, throwId, {
      repository: 'iiloni/website',
      authMode: 'webhook',
    }),
  );
});

test('keeps the confirmed new URL when an earlier refresh finishes', async () => {
  const webhookUrl = `${connection.webhookUrl}-new`;
  let finish!: () => void;
  serve([connection]);
  api.githubConnection.mockResolvedValueOnce(view([connection])).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve(view([connection]));
    }),
  );
  api.rotateGithubRepositoryUrl.mockResolvedValue({
    connection: repository({ ...connection, webhookUrl }),
  });
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check for new deliveries' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show webhook of iiloni/throw' }));
  fireEvent.click(screen.getByRole('button', { name: 'New URL' }));
  expect(api.rotateGithubRepositoryUrl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Make new URL' }));
  await waitFor(() => expect(screen.getByLabelText('Payload URL')).toHaveValue(webhookUrl));
  expect(api.rotateGithubRepositoryUrl).toHaveBeenCalledWith(workspaceId, throwId);
  await act(async () => finish());
  expect(screen.getByLabelText('Payload URL')).toHaveValue(webhookUrl);
});

const ruleButton = (name: RegExp) => screen.getByRole('button', { name });

test('offers no status rules on a server older than them', async () => {
  const { id: _, statusRules: __, ...legacy } = connection;
  api.githubConnection.mockResolvedValue({ connection: legacy });
  api.githubRepositories.mockResolvedValue({ connections: [] });
  render(<Settings />);
  await screen.findByRole('heading', { name: 'iiloni/throw' });
  expect(screen.queryByRole('heading', { name: 'Status rules' })).not.toBeInTheDocument();
  expect(screen.queryByText('Pull request merged')).not.toBeInTheDocument();
});

test('shows each rule’s status once for every repository, and a missing status as off', async () => {
  api.githubConnection.mockResolvedValue(
    view([connection, second], {
      prReadyForReview: inReview.id,
      prMerged: '019a0000-0000-7000-8000-0000000000ff',
    }),
  );
  api.githubRepositories.mockResolvedValue({ connections: [] });
  render(<Settings />);
  expect(await screen.findAllByRole('heading', { name: 'Status rules' })).toHaveLength(1);
  expect(screen.getByText(/in any of these repositories/)).toBeInTheDocument();
  expect(ruleButton(/^Ready for review/)).toHaveAccessibleName('Ready for review In review');
  expect(ruleButton(/^Pull request merged/)).toHaveAccessibleName('Pull request merged Off');
  expect(ruleButton(/^Issue closed/)).toHaveAccessibleName('Issue closed Off');
});

test('saves a picked status at once, then what the server answers', async () => {
  serve([connection]);
  let finish!: () => void;
  api.updateGithubStatusRules.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ statusRules: { ...NO_GITHUB_STATUS_RULES, prMerged: done.id } });
    }),
  );
  render(<Settings />);
  await screen.findByRole('heading', { name: 'Status rules' });
  fireEvent.keyDown(ruleButton(/^Pull request merged/), { key: 'Enter' });
  const menu = await screen.findByRole('menu');
  expect(within(menu).getByRole('menuitemradio', { name: 'Off' })).toBeChecked();
  fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Done' }));
  await waitFor(() =>
    expect(api.updateGithubStatusRules).toHaveBeenCalledWith(projectId, { prMerged: done.id }),
  );
  expect(ruleButton(/^Pull request merged/)).toHaveAccessibleName('Pull request merged Done');
  await act(async () => finish());
  expect(ruleButton(/^Pull request merged/)).toHaveAccessibleName('Pull request merged Done');
});

test('an older server saves the rules through the project’s connection', async () => {
  const { id: _, ...legacy } = connection;
  api.githubConnection.mockResolvedValue({ connection: legacy });
  api.githubRepositories.mockResolvedValue({ connections: [] });
  api.updateGithubConnection.mockResolvedValue({
    connection: { ...legacy, statusRules: { ...NO_GITHUB_STATUS_RULES, prDraftOpened: null } },
  });
  render(<Settings />);
  await screen.findByRole('heading', { name: 'Status rules' });
  fireEvent.keyDown(ruleButton(/^Draft pull request opened/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'In progress' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, {
      statusRules: { prDraftOpened: inProgress.id },
    }),
  );
  expect(api.updateGithubStatusRules).not.toHaveBeenCalled();
});

test('returns a rule that failed to save, says why and reloads the repositories', async () => {
  const { ApiError } = await import('@/lib/api');
  serve([connection]);
  api.updateGithubStatusRules.mockRejectedValue(new ApiError(400, 'Not a status of the project'));
  render(<Settings />);
  await screen.findByRole('heading', { name: 'Status rules' });
  fireEvent.keyDown(ruleButton(/^Issue closed/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('no longer in this project');
  expect(ruleButton(/^Issue closed/)).toHaveAccessibleName('Issue closed Off');
  await waitFor(() => expect(api.githubConnection).toHaveBeenCalledTimes(2));
});

test('saves picks one after another, each on the answer before it', async () => {
  serve([connection]);
  const answers: (() => void)[] = [];
  api.updateGithubStatusRules.mockImplementation(
    (_project: string, rules: Partial<GithubStatusRules>) =>
      new Promise((resolve) => {
        answers.push(() => resolve({ statusRules: { ...NO_GITHUB_STATUS_RULES, ...rules } }));
      }),
  );
  render(<Settings />);
  await screen.findByRole('heading', { name: 'Status rules' });
  fireEvent.keyDown(ruleButton(/^Pull request merged/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  fireEvent.keyDown(ruleButton(/^Issue closed/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  await waitFor(() => expect(answers).toHaveLength(1));
  await act(async () => answers[0]!());
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(api.updateGithubStatusRules).toHaveBeenLastCalledWith(projectId, {
    issueClosed: done.id,
  });
});

test('a phone picks a rule’s status in the drawer, off included', async () => {
  layout({ desktop: false });
  api.githubConnection.mockResolvedValue(view([connection], { prClosed: inReview.id }));
  api.githubRepositories.mockResolvedValue({ connections: [] });
  api.updateGithubStatusRules.mockResolvedValue({ statusRules: NO_GITHUB_STATUS_RULES });
  render(<Settings />);
  await screen.findByRole('heading', { name: 'Status rules' });
  fireEvent.click(ruleButton(/^Pull request closed/));
  const picker = within(await screen.findByRole('dialog', { name: 'Pull request closed' }));
  expect(picker.getByRole('radio', { name: 'In review' })).toBeChecked();
  fireEvent.click(picker.getByRole('radio', { name: 'Off' }));
  await waitFor(() =>
    expect(api.updateGithubStatusRules).toHaveBeenCalledWith(projectId, { prClosed: null }),
  );
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('says the rules wait while every repository is off', async () => {
  serve([{ ...connection, enabled: false }]);
  render(<Settings />);
  expect(
    await screen.findByText(/no rule moves a task until they are turned back on/),
  ).toBeInTheDocument();
});

test('says statuses are loading before offering any', async () => {
  serve([connection]);
  render(<Settings ruleStatuses={null} />);
  expect(await screen.findByText('Loading statuses…')).toBeInTheDocument();
});

const syncable: Bound = { ...connection, authMode: 'token', hasToken: true, canBackfill: true };
const synced = {
  prsScanned: 120,
  linksAdded: 4,
  linksUpdated: 1,
  releasesSynced: 3,
  bindingsAdded: 2,
  truncated: false,
};
const syncButton = () => screen.findByRole('button', { name: 'Sync now' });

test('offers no history sync on a server older than it', async () => {
  const { canBackfill: _, ...older } = connection;
  serve([{ ...older, authMode: 'token', hasToken: true }]);
  render(<Settings />);
  await screen.findByRole('heading', { name: 'iiloni/throw' });
  expect(screen.queryByText('Sync past PRs & releases')).not.toBeInTheDocument();
});

test('a webhook-only repository says the history needs a token, and offers to add one', async () => {
  serve([connection]);
  render(<Settings />);
  expect(await screen.findByText(/Needs a read-only GitHub access token/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add token' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit iiloni/throw' }));
  expect(dialog.getByLabelText('Personal access token')).toBeRequired();
});

test('a repository that is off says what turns the history sync on', async () => {
  serve([{ ...syncable, enabled: false, canBackfill: false }]);
  render(<Settings />);
  expect(await screen.findByText('Turn on deliveries to sync.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add token' })).not.toBeInTheDocument();
});

test('syncs each repository’s history apart, through a visit to another page', async () => {
  serve([syncable, { ...second, authMode: 'token', hasToken: true, canBackfill: true }]);
  let finish!: () => void;
  api.backfillGithub.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve(synced);
    }),
  );
  const page = render(<Settings />);
  await screen.findByRole('heading', { name: 'iiloni/catch' });
  fireEvent.click(section('iiloni/catch').getByRole('button', { name: 'Sync now' }));
  const busy = section('iiloni/catch').getByRole('button', { name: 'Syncing…' });
  expect(busy).toBeDisabled();
  expect(screen.getByText(/This can take a minute/)).toBeInTheDocument();
  // The other repository syncs on its own.
  expect(section('iiloni/throw').getByRole('button', { name: 'Sync now' })).toBeEnabled();
  fireEvent.click(busy);
  expect(api.backfillGithub).toHaveBeenCalledExactlyOnceWith(projectId, catchId);

  page.rerender(<Settings visible={false} />);
  page.rerender(<Settings />);
  expect(section('iiloni/catch').getByRole('button', { name: 'Syncing…' })).toBeDisabled();
  await act(async () => finish());
  const result = section('iiloni/catch').getByTestId('github-history-result');
  expect(result).toHaveTextContent(
    '4 links added, 1 link updated, 3 releases synced, 2 tasks matched to a release. 120 pull requests read.',
  );
  expect(result).not.toHaveTextContent('older pull requests');
  expect(section('iiloni/throw').queryByTestId('github-history-result')).not.toBeInTheDocument();
});

test('forgets a repository’s sync once the project stops following it', async () => {
  serve([syncable]);
  api.backfillGithub.mockResolvedValue(synced);
  api.unbindGithubRepository.mockResolvedValue(view([]));
  api.bindGithubRepository.mockResolvedValue(view([syncable]));
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByText('History synced')).toBeInTheDocument();
  api.githubRepositories.mockResolvedValue({ connections: [repository(syncable, [])] });
  fireEvent.click(screen.getByRole('button', { name: 'Stop following' }));
  fireEvent.click(
    within(screen.getByRole('dialog', { name: 'Stop following iiloni/throw?' })).getByRole(
      'button',
      { name: 'Stop following' },
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Follow iiloni/throw' }));
  expect(await syncButton()).toBeEnabled();
  expect(screen.queryByText('History synced')).not.toBeInTheDocument();
});

test('an older server syncs the one repository through the project', async () => {
  const { id: _, ...legacy } = syncable;
  api.githubConnection.mockResolvedValue({ connection: legacy });
  api.githubRepositories.mockResolvedValue({ connections: [] });
  api.backfillGithub.mockResolvedValue(synced);
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByText('History synced')).toBeInTheDocument();
  expect(api.backfillGithub).toHaveBeenCalledExactlyOnceWith(projectId, undefined);
});

test('says when a sync added nothing, and when GitHub held more than it read', async () => {
  serve([syncable]);
  api.backfillGithub.mockResolvedValue({
    prsScanned: 500,
    linksAdded: 0,
    linksUpdated: 0,
    releasesSynced: 0,
    bindingsAdded: 0,
    truncated: true,
  });
  render(<Settings />);
  fireEvent.click(await syncButton());
  const result = await screen.findByTestId('github-history-result');
  expect(result).toHaveTextContent('Nothing new to add. 500 pull requests read.');
  expect(result).toHaveTextContent(/some older pull requests or releases may be missing/);
});

test.each([
  [
    422,
    '{"error":"GitHub refused the access token. Paste a new one."}',
    undefined,
    'GitHub refused the access token. Paste a new one.',
  ],
  [
    409,
    '{"error":"An import is already running for this project."}',
    undefined,
    'An import is already running for this project.',
  ],
  [
    429,
    '{"error":"GitHub’s rate limit for this token is used up. Try again later."}',
    700,
    'GitHub’s rate limit for this token is used up. Try again in about 12 minutes.',
  ],
  [
    429,
    '{"error":"GitHub’s rate limit for this token is used up. Try again later."}',
    undefined,
    'GitHub’s rate limit for this token is used up. Try again later.',
  ],
  [
    502,
    '{"error":"GitHub could not be reached. Try again later."}',
    undefined,
    'GitHub could not be reached. Try again later.',
  ],
  [524, '<html>timeout</html>', undefined, 'The sync did not finish. Try again in a few minutes.'],
  [404, '404 Not Found', undefined, 'This server cannot sync GitHub history.'],
])('says why a sync failed (%i, %s) and can run again', async (code, body, wait, message) => {
  const { ApiError } = await import('@/lib/api');
  serve([syncable]);
  api.backfillGithub.mockRejectedValueOnce(new ApiError(code, body, false, wait));
  api.backfillGithub.mockResolvedValueOnce(synced);
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  // The repository may no longer be what the page shows.
  expect(api.githubConnection).toHaveBeenCalledTimes(2);
  fireEvent.click(await syncButton());
  expect(await screen.findByText('History synced')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each([
  [new DOMException('timed out', 'TimeoutError'), /may still finish on the server/],
  [new TypeError('Failed to fetch'), /Check your connection and try again/],
])('says a sync got no answer (%s)', async (failure, message) => {
  serve([syncable]);
  api.backfillGithub.mockRejectedValue(failure);
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
});

test('a sync refused because the repository changed shows what it needs now', async () => {
  const { ApiError } = await import('@/lib/api');
  serve([syncable]);
  api.githubConnection
    .mockResolvedValueOnce(view([syncable]))
    .mockResolvedValue(view([{ ...connection, canBackfill: false }]));
  api.backfillGithub.mockRejectedValue(
    new ApiError(422, '{"error":"Importing history needs an access token on the connection."}'),
  );
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('button', { name: 'Add token' })).toBeInTheDocument();
});
