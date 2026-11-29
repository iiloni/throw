import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type GithubConnection, NO_GITHUB_STATUS_RULES, type Status } from '@throw/shared';
import type { ContextType, ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { GithubConnectionContext, useGithubConnection } from '@/lib/githubSettings';
import { GithubConnectionSettings } from './GithubConnection';

const api = vi.hoisted(() => ({
  githubConnection: vi.fn(),
  createGithubConnection: vi.fn(),
  updateGithubConnection: vi.fn(),
  deleteGithubConnection: vi.fn(),
  rotateGithubSecret: vi.fn(),
  rotateGithubUrl: vi.fn(),
  backfillGithub: vi.fn(),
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
  for (const mock of Object.values(handlers)) mock?.mockReset();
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

const handlers = {
  dismissSecret: vi.fn(),
  showSecret: vi.fn(),
  retry: vi.fn(),
  refresh: vi.fn(),
  changed: vi.fn(),
  removed: vi.fn(),
  backfill: null,
  startBackfill: vi.fn(),
};
const projectId = '019a0000-0000-7000-8000-00000000000b';
const connection: GithubConnection = {
  projectId,
  workspaceId: '019a0000-0000-7000-8000-00000000000a',
  repository: 'iiloni/throw',
  authMode: 'webhook',
  enabled: true,
  hasToken: false,
  webhookUrl: 'https://throw.example.com/api/integrations/github/webhooks/token',
  createdAt: '2026-11-26T10:00:00.000Z',
  lastDelivery: null,
};

const status = (
  id: string,
  name: string,
  category: Status['category'],
  position = 'a0',
): Status => ({
  id: `019a0000-0000-7000-8000-0000000000${id}`,
  workspaceId: connection.workspaceId,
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
const withRules = (rules: Partial<typeof NO_GITHUB_STATUS_RULES> = {}): GithubConnection => ({
  ...connection,
  statusRules: { ...NO_GITHUB_STATUS_RULES, ...rules },
});

function renderWith(state: NonNullable<ContextType<typeof GithubConnectionContext>>) {
  return render(
    <GithubConnectionContext value={state}>
      <GithubConnectionSettings projectId={projectId} statuses={statuses} />
    </GithubConnectionContext>,
  );
}

function Settings({ visible = true }: { visible?: boolean }) {
  const settings = useGithubConnection(projectId);
  return (
    <GithubConnectionContext value={settings}>
      {visible && <GithubConnectionSettings projectId={projectId} statuses={statuses} />}
    </GithubConnectionContext>
  );
}

const ready = (value: GithubConnection | null) => ({
  state: { status: 'ready' as const, connection: value },
  ...handlers,
});

test('says an older server has no GitHub integration, offering nothing', () => {
  renderWith({ state: { status: 'unavailable' }, ...handlers });
  expect(screen.getByText('GitHub needs a newer Throw server')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Connect repository' })).not.toBeInTheDocument();
});

test('connects a pasted repository address and shows the URL and secret once', async () => {
  api.githubConnection.mockResolvedValue({ connection: null });
  let finish!: () => void;
  api.createGithubConnection.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ secret: 'throw_ghsec_once', connection });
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
  expect(api.createGithubConnection).toHaveBeenCalledWith(projectId, {
    repository: 'iiloni/throw',
    authMode: 'webhook',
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
  expect(screen.getByText(connection.repository)).toBeInTheDocument();
});

test('asks for a token only in token mode, and checks the repository first', async () => {
  renderWith(ready(null));
  expect(screen.queryByLabelText('Personal access token')).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(/Webhook and access token/));
  const token = screen.getByLabelText('Personal access token');
  expect(token).toHaveAttribute('type', 'password');
  fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'not a repo' } });
  fireEvent.submit(token.closest('form')!);
  expect(await screen.findByRole('alert')).toHaveTextContent('owner/name');
  expect(api.createGithubConnection).not.toHaveBeenCalled();
});

test('shows the connection and its last delivery, never a secret or token', () => {
  renderWith(
    ready({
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
    }),
  );
  expect(screen.getByText('iiloni/throw')).toBeInTheDocument();
  expect(screen.getByText('Webhook and access token')).toBeInTheDocument();
  expect(screen.getByLabelText('Payload URL')).toHaveValue(connection.webhookUrl);
  expect(screen.getByRole('status')).toHaveTextContent(/^Refused push/);
  expect(screen.getByText(/not iiloni\/throw/)).toBeInTheDocument();
  expect(screen.queryByLabelText('Secret')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check for new deliveries' }));
  expect(handlers.refresh).toHaveBeenCalled();
});

test('rotates the secret after confirming and reveals the new one', async () => {
  api.rotateGithubSecret.mockResolvedValue({ secret: 'throw_ghsec_new', connection });
  api.githubConnection.mockResolvedValue({ connection });
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'New secret' }));
  fireEvent.click(screen.getByRole('button', { name: 'Make new secret' }));
  await screen.findByRole('dialog', { name: 'Copy the new secret' });
  expect(screen.getByLabelText('Secret')).toHaveValue('throw_ghsec_new');
  expect(api.rotateGithubSecret).toHaveBeenCalledWith(projectId);
});

test('turns deliveries off and disconnects', async () => {
  api.updateGithubConnection.mockResolvedValue({ connection: { ...connection, enabled: false } });
  api.deleteGithubConnection.mockResolvedValue(new Response(null, { status: 204 }));
  renderWith(ready(connection));
  fireEvent.click(screen.getByRole('switch', { name: 'Receive deliveries' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, { enabled: false }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect GitHub' }));
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  await waitFor(() => expect(handlers.removed).toHaveBeenCalled());
  expect(api.deleteGithubConnection).toHaveBeenCalledWith(projectId);
});

test('edits the repository, and leaving token mode says the token is deleted', async () => {
  api.updateGithubConnection.mockResolvedValue({ connection });
  renderWith(ready({ ...connection, authMode: 'token', hasToken: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit GitHub connection' }));
  expect(dialog.getByLabelText('Replace access token')).toHaveValue('');
  fireEvent.click(screen.getByLabelText(/Webhook only/));
  expect(screen.getByText('Saving deletes the stored access token.')).toBeInTheDocument();
  fireEvent.change(dialog.getByLabelText('Repository'), { target: { value: 'iiloni/catch' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, {
      repository: 'iiloni/catch',
      authMode: 'webhook',
    }),
  );
});

test('keeps the confirmed new URL when an earlier refresh finishes', async () => {
  const webhookUrl = `${connection.webhookUrl}-new`;
  let finish!: () => void;
  api.githubConnection.mockResolvedValueOnce({ connection }).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ connection });
    }),
  );
  api.rotateGithubUrl.mockResolvedValue({ connection: { ...connection, webhookUrl } });
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check for new deliveries' }));
  fireEvent.click(screen.getByRole('button', { name: 'New URL' }));
  expect(api.rotateGithubUrl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Make new URL' }));
  await waitFor(() => expect(screen.getByLabelText('Payload URL')).toHaveValue(webhookUrl));
  expect(api.rotateGithubUrl).toHaveBeenCalledWith(projectId);
  await act(async () => finish());
  expect(screen.getByLabelText('Payload URL')).toHaveValue(webhookUrl);
});

const ruleButton = (name: RegExp) => screen.getByRole('button', { name });

test('offers no status rules on a server older than them', () => {
  renderWith(ready(connection));
  expect(screen.queryByRole('heading', { name: 'Status rules' })).not.toBeInTheDocument();
  expect(screen.queryByText('Pull request merged')).not.toBeInTheDocument();
});

test('shows each rule’s status, and a rule naming a missing status as off', () => {
  renderWith(
    ready(
      withRules({
        prReadyForReview: inReview.id,
        prMerged: '019a0000-0000-7000-8000-0000000000ff',
      }),
    ),
  );
  expect(screen.getByRole('heading', { name: 'Status rules' })).toBeInTheDocument();
  expect(ruleButton(/^Ready for review/)).toHaveAccessibleName('Ready for review In review');
  expect(ruleButton(/^Pull request merged/)).toHaveAccessibleName('Pull request merged Off');
  expect(ruleButton(/^Issue closed/)).toHaveAccessibleName('Issue closed Off');
});

test('saves a picked status at once, then what the server answers', async () => {
  let finish!: () => void;
  api.updateGithubConnection.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ connection: withRules({ prMerged: done.id }) });
    }),
  );
  renderWith(ready(withRules()));
  fireEvent.keyDown(ruleButton(/^Pull request merged/), { key: 'Enter' });
  const menu = await screen.findByRole('menu');
  expect(within(menu).getByRole('menuitemradio', { name: 'Off' })).toBeChecked();
  fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Done' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, {
      statusRules: { prMerged: done.id },
    }),
  );
  expect(ruleButton(/^Pull request merged/)).toHaveAccessibleName('Pull request merged Done');
  await act(async () => finish());
  expect(handlers.changed).toHaveBeenCalledWith(withRules({ prMerged: done.id }));
});

test('turns a rule off', async () => {
  api.updateGithubConnection.mockResolvedValue({ connection: withRules() });
  renderWith(ready(withRules({ prDraftOpened: inProgress.id })));
  fireEvent.keyDown(ruleButton(/^Draft pull request opened/), { key: 'Enter' });
  const menu = await screen.findByRole('menu');
  expect(within(menu).getByRole('menuitemradio', { name: 'In progress' })).toBeChecked();
  fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Off' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, {
      statusRules: { prDraftOpened: null },
    }),
  );
});

test('returns a rule that failed to save, says why and reloads the connection', async () => {
  const { ApiError } = await import('@/lib/api');
  api.updateGithubConnection.mockRejectedValue(new ApiError(400, 'Not a status of the project'));
  renderWith(ready(withRules()));
  fireEvent.keyDown(ruleButton(/^Issue closed/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('no longer in this project');
  expect(ruleButton(/^Issue closed/)).toHaveAccessibleName('Issue closed Off');
  expect(handlers.refresh).toHaveBeenCalled();
  expect(handlers.changed).not.toHaveBeenCalled();
});

test('saves picks one after another, each on the answer before it', async () => {
  const answers: (() => void)[] = [];
  api.updateGithubConnection.mockImplementation(
    (_project: string, body: { statusRules: object }) =>
      new Promise((resolve) => {
        answers.push(() => resolve({ connection: withRules(body.statusRules) }));
      }),
  );
  renderWith(ready(withRules()));
  fireEvent.keyDown(ruleButton(/^Pull request merged/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  fireEvent.keyDown(ruleButton(/^Issue closed/), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Done' }));
  await waitFor(() => expect(answers).toHaveLength(1));
  await act(async () => answers[0]!());
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(api.updateGithubConnection).toHaveBeenLastCalledWith(projectId, {
    statusRules: { issueClosed: done.id },
  });
});

test('a phone picks a rule’s status in the drawer, off included', async () => {
  layout({ desktop: false });
  api.updateGithubConnection.mockResolvedValue({ connection: withRules({ prClosed: done.id }) });
  renderWith(ready(withRules({ prClosed: inReview.id })));
  fireEvent.click(ruleButton(/^Pull request closed/));
  const picker = within(await screen.findByRole('dialog', { name: 'Pull request closed' }));
  expect(picker.getByRole('radio', { name: 'In review' })).toBeChecked();
  fireEvent.click(picker.getByRole('radio', { name: 'Off' }));
  await waitFor(() =>
    expect(api.updateGithubConnection).toHaveBeenCalledWith(projectId, {
      statusRules: { prClosed: null },
    }),
  );
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('says the rules wait while deliveries are off', () => {
  renderWith(ready({ ...withRules(), enabled: false }));
  expect(
    screen.getByText(/no rule moves a task until they are turned back on/),
  ).toBeInTheDocument();
});

test('says statuses are loading before offering any', () => {
  render(
    <GithubConnectionContext value={ready(withRules())}>
      <GithubConnectionSettings projectId={projectId} statuses={null} />
    </GithubConnectionContext>,
  );
  expect(screen.getByText('Loading statuses…')).toBeInTheDocument();
});

const syncable: GithubConnection = {
  ...connection,
  authMode: 'token',
  hasToken: true,
  canBackfill: true,
};
const synced = {
  prsScanned: 120,
  linksAdded: 4,
  linksUpdated: 1,
  releasesSynced: 3,
  bindingsAdded: 2,
  truncated: false,
};
const syncButton = () => screen.findByRole('button', { name: 'Sync now' });

test('offers no history sync on a server older than it', () => {
  renderWith(ready({ ...connection, authMode: 'token', hasToken: true }));
  expect(screen.queryByRole('heading', { name: 'History' })).not.toBeInTheDocument();
});

test('a webhook-only connection says the history needs a token, and offers to add one', () => {
  renderWith(ready({ ...connection, canBackfill: false }));
  expect(screen.getByText(/Needs a read-only GitHub access token/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add token' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit GitHub connection' }));
  expect(dialog.getByLabelText('Personal access token')).toBeRequired();
});

test('a connection that is off says what turns the history sync on', () => {
  renderWith(ready({ ...syncable, enabled: false, canBackfill: false }));
  expect(screen.getByText('Turn on Receive deliveries to sync.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add token' })).not.toBeInTheDocument();
});

test('syncs the history once at a time, through a visit to another page, and sums it up', async () => {
  api.githubConnection.mockResolvedValue({ connection: syncable });
  let finish!: () => void;
  api.backfillGithub.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve(synced);
    }),
  );
  const page = render(<Settings />);
  fireEvent.click(await syncButton());
  const busy = screen.getByRole('button', { name: 'Syncing…' });
  expect(busy).toBeDisabled();
  expect(screen.getByText(/This can take a minute/)).toBeInTheDocument();
  fireEvent.click(busy);
  expect(api.backfillGithub).toHaveBeenCalledExactlyOnceWith(projectId);

  page.rerender(<Settings visible={false} />);
  page.rerender(<Settings />);
  expect(screen.getByRole('button', { name: 'Syncing…' })).toBeDisabled();
  await act(async () => finish());
  const result = screen.getByTestId('github-history-result');
  expect(result).toHaveTextContent(
    '4 links added, 1 link updated, 3 releases synced, 2 tasks matched to a release. 120 pull requests read.',
  );
  expect(result).not.toHaveTextContent('older pull requests');
  expect(await syncButton()).toBeEnabled();
});

test('says when a sync added nothing, and when GitHub held more than it read', async () => {
  api.githubConnection.mockResolvedValue({ connection: syncable });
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
  api.githubConnection.mockResolvedValue({ connection: syncable });
  api.backfillGithub.mockRejectedValueOnce(new ApiError(code, body, false, wait));
  api.backfillGithub.mockResolvedValueOnce(synced);
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  // The connection may no longer be what the page shows.
  expect(api.githubConnection).toHaveBeenCalledTimes(2);
  fireEvent.click(await syncButton());
  expect(await screen.findByText('History synced')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test.each([
  [new DOMException('timed out', 'TimeoutError'), /may still finish on the server/],
  [new TypeError('Failed to fetch'), /Check your connection and try again/],
])('says a sync got no answer (%s)', async (failure, message) => {
  api.githubConnection.mockResolvedValue({ connection: syncable });
  api.backfillGithub.mockRejectedValue(failure);
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
});

test('a sync refused because the connection changed shows what it needs now', async () => {
  const { ApiError } = await import('@/lib/api');
  api.githubConnection
    .mockResolvedValueOnce({ connection: syncable })
    .mockResolvedValue({ connection: { ...connection, canBackfill: false } });
  api.backfillGithub.mockRejectedValue(
    new ApiError(422, '{"error":"Importing history needs an access token on the connection."}'),
  );
  render(<Settings />);
  fireEvent.click(await syncButton());
  expect(await screen.findByRole('button', { name: 'Add token' })).toBeInTheDocument();
});

test('leaves out what a sync of another repository did', () => {
  renderWith({
    ...ready(syncable),
    backfill: {
      createdAt: syncable.createdAt,
      repository: 'iiloni/catch',
      status: 'done',
      result: synced,
    },
  });
  expect(screen.queryByTestId('github-history-result')).not.toBeInTheDocument();
});
