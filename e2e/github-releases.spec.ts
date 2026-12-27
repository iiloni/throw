import { createHmac, randomUUID } from 'node:crypto';
import { githubReleaseSchema } from '../packages/shared/src/github';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { fixture } from './board-helpers';
import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT, createAccount, shapeRows } from './helpers';
import { endOpenRequests } from './server-connection';

test('manual releases and lightweight tags survive disconnect and stay project scoped @api', async ({
  request,
}) => {
  const { headers } = await createAccount(request);
  const stranger = await createAccount(request);
  const [workspace] = await shapeRows(request, 'workspaces', headers);
  const projectId = randomUUID();
  expect(
    (
      await request.post('/api/projects', {
        headers,
        data: {
          id: projectId,
          workspaceId: workspace!.id,
          key: 'REL',
          name: 'Release tests',
          color: 'teal',
          position: 'a0',
          icon: null,
          statuses: STARTER_STATUSES.map((status) => ({
            ...status,
            id: randomUUID(),
            position: 'a0',
            isDefault: true,
          })),
        },
      })
    ).status(),
  ).toBe(201);
  const base = `/api/integrations/github/projects/${projectId}`;
  const path = `${base}/releases`;
  const manual = { repo: 'Octo/Repo', tagName: 'v0', isDraft: true };
  expect((await request.post(path, { headers: stranger.headers, data: manual })).status()).toBe(
    404,
  );
  const response = await request.post(path, { headers, data: manual });
  expect(response.status()).toBe(201);
  expect(githubReleaseSchema.parse(await response.json())).toMatchObject({
    isDraft: true,
    publishedAt: null,
    repo: 'octo/repo',
  });
  const replay = await request.post(path, { headers, data: { ...manual, tagName: ' v0 ' } });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ tagName: 'v0', txid: null });
  expect((await request.post(path, { headers, data: { ...manual, name: 'Other' } })).status()).toBe(
    409,
  );
  const connected = await request.post(base, { headers, data: { repository: 'Octo/Repo' } });
  const { secret, connection } = await connected.json();
  const body = JSON.stringify({
    repository: { full_name: 'octo/repo' },
    ref: 'refs/tags/v1',
    after: 'a'.repeat(40),
    deleted: false,
  });
  const push = await request.post(new URL(connection.webhookUrl).pathname, {
    data: body,
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'push',
      'X-GitHub-Delivery': randomUUID(),
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
  });
  expect(push.status()).toBe(200);
  expect((await request.delete(base, { headers })).status()).toBe(204);
  expect((await (await request.get(path, { headers })).json()).releases).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: 'tag', tagName: 'v1' }),
      expect.objectContaining({ source: 'manual', tagName: 'v0' }),
    ]),
  );
  expect((await request.get(path, { headers: stranger.headers })).status()).toBe(404);
});

test('a task is put in and taken out of releases, connected or not', async ({
  page,
  context,
  isMobile,
}) => {
  const board = await fixture(page);
  const id = board.ids['Low priority']!;
  for (const data of [
    { tagName: 'v1.0.0', name: 'First light', publishedAt: '2026-11-01T12:00:00Z' },
    { tagName: 'v1.1.0-rc.1', isPrerelease: true, publishedAt: '2026-11-10T12:00:00Z' },
    { tagName: 'v1.1.0', isDraft: true },
  ]) {
    const made = await page.request.post(
      `/api/integrations/github/projects/${board.projectId}/releases`,
      { headers: board.headers, data: { repo: 'octo-org/website', ...data } },
    );
    expect(made.status()).toBe(201);
  }
  const bindings = async () =>
    (await shapeRows(page.request, 'task-github-releases', board.headers)).filter(
      (row) => row.task_id === id,
    ).length;
  await page.goto(`/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${id}`);
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Low priority', {
    timeout: APP_LOAD_TIMEOUT,
  });

  // From More, as well as from the Links tab below. Recorded releases need no connection.
  await page
    .getByRole('toolbar', { name: 'Task controls', exact: true })
    .getByRole('button', { name: 'More task actions', exact: true })
    .click();
  const more = isMobile
    ? page.getByRole('dialog', { name: 'More' })
    : page.getByRole('region', { name: 'More', exact: true });
  await more.getByRole('button', { name: 'Link to GitHub', exact: true }).click();
  const list = page.getByRole('listbox', { name: 'GitHub items to link' });
  const field = page.getByRole('combobox', { name: 'Find on GitHub' });
  await expect(page.locator('[data-github-note]')).toContainText('Connect the project');
  await expect(field).toHaveAttribute('placeholder', 'Search releases');
  await expect(list.getByRole('option')).toHaveText([
    /v1\.1\.0-rc\.1Pre-release/,
    /v1\.0\.0First light/,
    /v1\.1\.0Draft/,
  ]);
  const first = list.locator('[data-release-option="v1.0.0"]');
  const candidate = list.locator('[data-release-option="v1.1.0-rc.1"]');
  await first.click();
  await candidate.click();
  // Choosing keeps the picker open, with what is chosen marked.
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(candidate).toHaveAttribute('aria-selected', 'true');
  await expect.poll(bindings).toBe(2);
  await page.screenshot({ path: test.info().outputPath('picker-releases.png') });
  await field.fill('first');
  await expect(list.getByRole('option')).toHaveCount(1);
  await field.press('Enter');
  await expect(first).toHaveAttribute('aria-selected', 'false');
  await field.press('Enter');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect.poll(bindings).toBe(2);
  // Offline they can be read, not changed.
  await context.setOffline(true);
  await endOpenRequests(page);
  await expect(page.locator('[data-github-note]')).toContainText('You are offline.');
  await expect(first).toBeDisabled();
  await context.setOffline(false);
  await expect(first).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);

  // The task's Links tab turned to what was chosen; a pill's own button takes it back out.
  const pills = pane.getByRole('list', { name: 'Releases' });
  await expect(pills.getByRole('listitem')).toHaveText([/v1\.1\.0-rc\.1/, 'v1.0.0']);
  await page.screenshot({ path: test.info().outputPath('release-pills.png') });
  await pills.getByRole('button', { name: 'Remove release v1.0.0', exact: true }).click();
  await expect(pills.getByRole('listitem')).toHaveText([/v1\.1\.0-rc\.1/]);
  await expect.poll(bindings).toBe(1);
  await pane.getByRole('button', { name: 'Link to GitHub', exact: true }).click();
  await expect(first).toHaveAttribute('aria-selected', 'false');
  await candidate.click();
  await expect(candidate).toHaveAttribute('aria-selected', 'false');
  await expect.poll(bindings).toBe(0);
  await page.keyboard.press('Escape');
  await expect(pills).toHaveCount(0);
});
