import { createHmac, randomUUID } from 'node:crypto';
import { card, fixture, taskRow } from './board-helpers';
import { type APIRequestContext, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows } from './helpers';
import { endOpenRequests } from './server-connection';

type Headers = Record<string, string>;
const REPO = 'octo-org/website';

/** Connects the project to the repository and returns a sender of signed deliveries. */
async function connect(request: APIRequestContext, headers: Headers, projectId: string) {
  const response = await request.post(`/api/integrations/github/projects/${projectId}`, {
    headers,
    data: { repository: REPO },
  });
  expect(response.status()).toBe(201);
  const {
    secret,
    connection: { webhookUrl },
  } = await response.json();
  return async (event: string, fields: Record<string, unknown>) => {
    const body = JSON.stringify({ repository: { full_name: REPO }, ...fields });
    const delivered = await request.post(new URL(webhookUrl).pathname, {
      data: body,
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': event,
        'X-GitHub-Delivery': randomUUID(),
        'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
    });
    expect(delivered.status(), await delivered.text()).toBe(200);
  };
}

/** An open pull request for `key`, approved, with one failing and two passing checks. */
async function reviewedPull(send: Awaited<ReturnType<typeof connect>>, key: string) {
  const pr = {
    number: 42,
    title: `Rework the review flow (${key})`,
    head: { ref: `feat/${key.toLowerCase()}-review`, sha: 'abc123' },
    state: 'open',
    draft: false,
    updated_at: '2026-11-25T09:00:00Z',
  };
  await send('pull_request', { pull_request: pr });
  await send('pull_request_review', {
    pull_request: pr,
    review: { id: 1, user: { id: 7 }, state: 'approved' },
  });
  const run = (id: number, conclusion: string) => ({
    id,
    check_suite: { id },
    head_sha: pr.head.sha,
    status: 'completed',
    conclusion,
    pull_requests: [{ number: pr.number }],
  });
  await send('check_run', { check_run: run(1, 'success') });
  await send('check_run', { check_run: run(2, 'success') });
  await send('check_run', { check_run: run(3, 'failure') });
  return pr;
}

async function linkRows(request: APIRequestContext, headers: Headers) {
  return shapeRows(request, 'task-github-links', headers);
}

/** Opens the Links tab of a phone's or a narrow desktop pane, as these tests keep it. */
async function showLinks(page: Page) {
  const pane = page.getByLabel('Task', { exact: true });
  const tab = pane.getByRole('tab', { name: /^Links/ });
  await expect(tab).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // The pane remembers its tab, and the open tab's button folds it away.
  if ((await tab.getAttribute('aria-expanded')) !== 'true') await tab.click();
  await expect(tab).toHaveAttribute('aria-expanded', 'true');
  return pane;
}

test('a linked pull request shows on its card and as a live card in the task pane', async ({
  page,
  isMobile,
}) => {
  const board = await fixture(page);
  const id = board.ids['Review this']!;
  const row = await taskRow(page, board.headers, id);
  const key = `BRD-${row?.number}`;
  const send = await connect(page.request, board.headers, board.projectId);
  const pr = await reviewedPull(send, key);
  await expect.poll(async () => (await linkRows(page.request, board.headers)).length).toBe(1);

  const reviewCard = card(page, 'Review this');
  const mark = reviewCard.locator('[data-github-mark]');
  await expect(mark).toHaveText('#42');
  await expect(mark).toHaveAttribute('data-color', 'red');
  await expect(card(page, 'Low priority').locator('[data-github-mark]')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('board-mark.png') });

  if (isMobile) {
    // A touch screen's mark is only a mark: tapping it opens the task, as the rest of the card.
    await expect(reviewCard.getByRole('img', { name: /^Pull request #42, open/ })).toBeVisible();
    await expect(reviewCard.getByRole('link')).toHaveCount(0);
    await mark.tap();
  } else {
    // A mouse lingers on the mark for a glass preview, whose links open GitHub, not the task.
    const link = reviewCard.getByRole('link', { name: /Pull request #42, open, checks failing/ });
    await expect(link).toHaveAttribute('href', `https://github.com/${REPO}/pull/42`);
    await expect(link).toHaveAttribute('target', '_blank');
    await link.hover();
    const preview = page.locator('[data-github-preview]');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(pr.title);
    await expect(preview).toContainText('Approved');
    await expect(preview).not.toContainText(pr.head.ref);
    await expect(preview.getByRole('img', { name: 'Checks: 1 failed, 2 passed' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('board-preview.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    // The theme cross-fades; the capture waits for it to settle.
    await page.waitForTimeout(800);
    await page.screenshot({ path: test.info().outputPath('board-preview-dark.png') });
    await page.emulateMedia({ colorScheme: 'light' });
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      preview.getByRole('link', { name: /Open on GitHub/ }).click(),
    ]);
    expect(popup.url()).toBe(`https://github.com/${REPO}/pull/42`);
    await popup.close();
    // Neither the press nor the click opened the task or picked the card up.
    await expect(page.getByLabel('Task', { exact: true })).toHaveCount(0);
    await expect(reviewCard).not.toHaveAttribute('aria-current', 'true');
    await page.mouse.move(0, 0);
    await expect(preview).toHaveCount(0);
    // The keyboard reaches the mark from its card and previews it on focus.
    await reviewCard.focus();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await expect(preview).toBeVisible();
    await page.keyboard.press('Escape');
    await reviewCard.click();
  }

  const pane = await showLinks(page);
  const github = pane.getByRole('region', { name: 'GitHub' });
  const item = github.getByRole('link', { name: new RegExp(`Pull request ${REPO}#42`) });
  await expect(item).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(item).toHaveAttribute('href', `https://github.com/${REPO}/pull/42`);
  await expect(item).toContainText(pr.title);
  await expect(item).toContainText('Open');
  await expect(item).toContainText('Approved');
  await expect(item).not.toContainText(pr.head.ref);
  await page.screenshot({ path: test.info().outputPath('task-pane-pull.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(800);
  await page.screenshot({ path: test.info().outputPath('task-pane-pull-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });

  // A delivery updates the card where it is: merged, it turns violet on the board too.
  await send('pull_request', {
    pull_request: {
      ...pr,
      state: 'closed',
      merged: true,
      merged_at: '2026-11-26T07:00:00Z',
      updated_at: '2026-11-26T07:00:00Z',
    },
  });
  await expect(item).toContainText('Merged');
  await expect(item).not.toContainText('Open');
  if (!isMobile) await expect(mark).toHaveAttribute('data-color', 'violet');

  await github.getByRole('button', { name: `Remove pull request ${REPO}#42` }).click();
  await expect(github).toHaveCount(0);
  await expect.poll(async () => (await linkRows(page.request, board.headers)).length).toBe(0);
  if (!isMobile) await expect(mark).toHaveCount(0);
});

type Board = Awaited<ReturnType<typeof fixture>>;
const lowPriority = (board: Board) =>
  `/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${board.ids['Low priority']}`;
const openPicker = (page: Page) =>
  page
    .getByLabel('Task', { exact: true })
    .getByRole('button', { name: 'Link to GitHub', exact: true });
const linkTask = (page: Page) =>
  page
    .getByLabel('Task', { exact: true })
    .getByRole('button', { name: 'Link a task', exact: true });

test('Link to GitHub comes with a connection, and task relations take no pasted address', async ({
  page,
}) => {
  const board = await fixture(page);
  await page.goto(lowPriority(board));
  await showLinks(page);
  // Unconnected and without releases, there is nothing on GitHub to link.
  await expect(linkTask(page)).toBeVisible();
  await expect(openPicker(page)).toHaveCount(0);

  await connect(page.request, board.headers, board.projectId);
  await page.reload();
  await showLinks(page);
  await expect(openPicker(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('links-tab.png') });
  // The relation picker takes tasks only: a pasted address is a search like any other.
  await linkTask(page).click();
  await page
    .getByRole('combobox', { name: 'Find a task' })
    .fill(`https://github.com/${REPO}/pull/3`);
  await expect(
    page.getByRole('listbox', { name: 'Tasks to link' }).getByRole('option'),
  ).toHaveCount(0);
  await expect(page.getByRole('radiogroup', { name: 'Relation' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('combobox', { name: 'Find a task' })).toHaveCount(0);
});

test('a pasted pull request or issue links from Link to GitHub, which says when it is offline', async ({
  page,
  context,
}) => {
  const board = await fixture(page);
  await connect(page.request, board.headers, board.projectId);
  await page.goto(lowPriority(board));
  let pane = await showLinks(page);
  await openPicker(page).click();
  const field = page.getByRole('combobox', { name: 'Find on GitHub' });
  const option = page.locator('[data-github-option]');
  await expect(field).toHaveAttribute('placeholder', 'Paste a pull request or issue, or #123');
  // Another repository's item is explained rather than offered.
  await field.fill('https://github.com/someone/else/pull/3');
  await expect(option).toContainText(`This project follows ${REPO}.`);
  await expect(option).toBeDisabled();
  // A bare number could be either kind.
  await field.fill('#81');
  await expect(option).toHaveText([/Link pull request #81/, /Link issue #81/]);
  await page.screenshot({ path: test.info().outputPath('picker-github.png') });
  await option.filter({ hasText: 'issue' }).click();
  // Linking redraws the task as the picker closes, which outlasts five seconds on a slow page.
  await expect(field).toHaveCount(0, { timeout: 15_000 });

  pane = await showLinks(page);
  const github = pane.getByRole('region', { name: 'GitHub' });
  await expect(github.getByRole('heading', { name: 'Issues' })).toBeVisible();
  const issue = github.getByRole('link', { name: new RegExp(`Issue ${REPO}#81`) });
  await expect(issue).toContainText('Open');
  await expect.poll(async () => (await linkRows(page.request, board.headers)).length).toBe(1);

  // A pull request from one of its pages, with Enter; the same issue again is already there.
  await openPicker(page).click();
  await field.fill('#81');
  await expect(option).toHaveCount(1);
  await expect(option).toContainText('Linked');
  await expect(option).toBeDisabled();
  await field.fill(`https://github.com/${REPO}/pull/82/files`);
  await expect(option).toContainText('Link pull request #82');
  await field.press('Enter');
  await expect(field).toHaveCount(0, { timeout: 15_000 });
  await expect(
    github.getByRole('link', { name: new RegExp(`Pull request ${REPO}#82`) }),
  ).toBeVisible();

  // Offline, the picker says so and offers nothing to change.
  await openPicker(page).click();
  await expect(field).toBeVisible();
  await context.setOffline(true);
  await endOpenRequests(page);
  await expect(page.locator('[data-github-note]')).toContainText('You are offline.');
  await field.fill('#83');
  await expect(option).toHaveCount(0);
  await context.setOffline(false);
  await expect(option).toHaveCount(2);
  await page.keyboard.press('Escape');
});

test('links outlive the connection and can be removed, with nothing more to link', async ({
  page,
}) => {
  const board = await fixture(page);
  await connect(page.request, board.headers, board.projectId);
  for (const item of ['issues/81', 'pull/82']) {
    const linked = await page.request.post(
      `/api/integrations/github/tasks/${board.ids['Low priority']}/links`,
      { headers: board.headers, data: { url: `https://github.com/${REPO}/${item}` } },
    );
    expect(linked.ok(), await linked.text()).toBe(true);
  }
  await page.goto(lowPriority(board));
  let pane = await showLinks(page);
  await expect(openPicker(page)).toBeVisible();
  const removed = await page.request.delete(
    `/api/integrations/github/projects/${board.projectId}`,
    { headers: board.headers },
  );
  expect(removed.ok()).toBe(true);
  await page.reload();
  pane = await showLinks(page);
  for (const name of [`Remove issue ${REPO}#81`, `Remove pull request ${REPO}#82`])
    await pane.getByRole('region', { name: 'GitHub' }).getByRole('button', { name }).click();
  await expect(pane.getByRole('region', { name: 'GitHub' })).toHaveCount(0);
  await expect(linkTask(page)).toBeVisible();
  await expect(openPicker(page)).toHaveCount(0);
});

test('the picker browses and searches GitHub’s pull requests and issues, and links one', async ({
  page,
}) => {
  const board = await fixture(page);
  await connect(page.request, board.headers, board.projectId);
  const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
  const item = (kind: 'pr' | 'issue', number: number, title: string, state = 'open', day = 1) => ({
    repo: REPO,
    kind,
    number,
    url: `https://github.com/${REPO}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    title,
    state,
    updatedAt: at(day),
  });
  const recent = [
    item('issue', 40, 'Crash reporter', 'open', 9),
    item('pr', 12, 'Fix the crash on start', 'draft', 8),
    item('pr', 3, 'Old cleanup', 'merged', 2),
  ];
  const asked: string[] = [];
  // GitHub stands behind the server, so its answers are stubbed at the app's own API.
  await page.route('**/api/integrations/github/projects/*/items*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    asked.push(query.toString());
    const items = query.has('number')
      ? recent.filter((row) => row.number === Number(query.get('number')))
      : query.has('q')
        ? [item('pr', 12, 'Fix the crash on start', 'draft', 8), item('issue', 77, 'Crash on save')]
        : recent;
    await route.fulfill({ json: { items, gaps: [] } });
  });
  await page.goto(
    `/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${board.ids['Low priority']}`,
  );
  let pane = await showLinks(page);
  const open = () => pane.getByRole('button', { name: 'Link to GitHub', exact: true });
  await open().click();
  const field = page.getByRole('combobox', { name: 'Find on GitHub' });
  const option = page.locator('[data-github-option]');
  await expect(field).toHaveAttribute('placeholder', 'Search or paste a pull request or issue');
  await expect(option).toHaveText([
    /Crash reporter.*Issue #40/,
    /Fix the crash on start.*Pull request #12/,
    /Old cleanup.*Pull request #3/,
  ]);
  await page.screenshot({ path: test.info().outputPath('picker-recent.png') });

  // Typing filters what is loaded, then adds what GitHub's search finds.
  await field.fill('crash');
  await expect(option).toHaveText([/Crash reporter/, /Fix the crash on start/, /Crash on save/]);
  expect(asked).toContain('q=crash');
  await page.screenshot({ path: test.info().outputPath('picker-search.png') });

  // A number names the one item it is.
  await field.fill('#40');
  await expect(option).toHaveText([/Crash reporter.*Issue #40/]);
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  pane = await showLinks(page);
  await expect(
    pane
      .getByRole('region', { name: 'GitHub' })
      .getByRole('link', { name: new RegExp(`Issue ${REPO}#40`) }),
  ).toBeVisible();

  // Linked, it is marked among the recent items.
  await open().click();
  await expect(option.first()).toContainText('Linked');
  await expect(option.first()).toBeDisabled();
  await page.keyboard.press('Escape');

  // A server older than search answers 404: pasting and numbers work as before.
  await page.unroute('**/api/integrations/github/projects/*/items*');
  await page.route('**/api/integrations/github/projects/*/items*', (route) =>
    route.fulfill({ status: 404, body: 'Not Found' }),
  );
  await page.reload();
  pane = await showLinks(page);
  await open().click();
  await expect(field).toHaveAttribute('placeholder', 'Paste a pull request or issue, or #123');
  await field.fill('#81');
  await expect(option).toHaveText([/Link pull request #81/, /Link issue #81/]);
});

test('a project following two repositories offers a number in each and links from either', async ({
  page,
}) => {
  const board = await fixture(page);
  const SECOND = 'octo-org/api';
  await connect(page.request, board.headers, board.projectId);
  const added = await page.request.post(
    `/api/integrations/github/workspaces/${board.workspaceId}/connections`,
    { headers: board.headers, data: { repository: SECOND, projectIds: [board.projectId] } },
  );
  expect(added.status(), await added.text()).toBe(201);
  await page.goto(
    `/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${board.ids['Low priority']}`,
  );
  let pane = await showLinks(page);
  const open = () => pane.getByRole('button', { name: 'Link to GitHub', exact: true });
  await open().click();
  const field = page.getByRole('combobox', { name: 'Find on GitHub' });
  const option = page.locator('[data-github-option]');
  await expect(page.getByRole('status')).toContainText(
    `from ${REPO} or ${SECOND}, or its number, such as #123 or website#123.`,
  );

  // A bare number could be either kind in either repository, each named.
  await field.fill('#7');
  await expect(option).toHaveText([
    new RegExp(`Link pull request #7${REPO}`),
    new RegExp(`Link issue #7${REPO}`),
    new RegExp(`Link pull request #7${SECOND}`),
    new RegExp(`Link issue #7${SECOND}`),
  ]);
  await page.screenshot({ path: test.info().outputPath('picker-two-repositories.png') });
  // The repository's name narrows it to that one; another repository's is explained.
  await field.fill('api#7');
  await expect(option).toHaveText([/Link pull request #7/, /Link issue #7/]);
  await expect(option.first()).toContainText(SECOND);
  await field.fill('someone/else#7');
  await expect(option).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText(`This project follows ${REPO} and ${SECOND}.`);

  // An address from the second repository links.
  await field.fill(`https://github.com/${SECOND}/pull/9/files`);
  await expect(option).toHaveCount(1);
  await expect(option).toContainText(SECOND);
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  pane = await showLinks(page);
  await expect(
    pane
      .getByRole('region', { name: 'GitHub' })
      .getByRole('link', { name: new RegExp(`Pull request ${SECOND}#9`) }),
  ).toBeVisible();
  await expect
    .poll(async () => (await linkRows(page.request, board.headers)).map((row) => row.repo))
    .toEqual([SECOND]);
});

test('a late cancelled CI suite leaves the replacement checks passing', async ({ page }) => {
  const board = await fixture(page);
  const row = await taskRow(page, board.headers, board.ids['Review this']!);
  const send = await connect(page.request, board.headers, board.projectId);
  const pull = {
    number: 42,
    title: `Check the replacement (BRD-${row?.number})`,
    head: { ref: 'retry-ci', sha: '123abc' },
    state: 'open',
    updated_at: '2026-11-25T09:00:00Z',
  };
  await send('pull_request', { pull_request: pull });
  const workflow = (suite: number, number: number) =>
    send('workflow_run', {
      workflow_run: {
        check_suite_id: suite,
        head_sha: pull.head.sha,
        run_number: number,
        workflow_id: 13,
      },
    });
  const job = (suite: number, id: number, conclusion: string) =>
    send('check_run', {
      check_run: {
        id,
        name: 'validation',
        check_suite: { id: suite },
        head_sha: pull.head.sha,
        status: 'completed',
        conclusion,
      },
    });
  await workflow(2, 101);
  await job(2, 20, 'success');
  await job(1, 10, 'failure');
  await send('check_suite', {
    check_suite: { id: 1, head_sha: pull.head.sha, status: 'completed', conclusion: 'cancelled' },
  });
  await workflow(1, 100);

  const checks = { state: 'passing', passed: 1, failed: 0, pending: 0 };
  const checksFor = async (number: number) => {
    const rows = await linkRows(page.request, board.headers);
    const summary = rows.find((row) => Number(row.number) === number)?.checks_summary;
    return typeof summary === 'string' ? JSON.parse(summary) : summary;
  };
  await expect.poll(() => checksFor(42)).toEqual(checks);

  // A PR first seen after the checks were delivered builds the same summary from receipts.
  const second = await taskRow(page, board.headers, board.ids['Low priority']!);
  await send('pull_request', {
    pull_request: { ...pull, number: 43, title: `Check receipt replay (BRD-${second?.number})` },
  });
  await expect.poll(() => checksFor(43)).toEqual(checks);
});

test('a wide desktop pane opens its side column for a task with only GitHub links', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'A phone keeps its stacked layout (ADR 0009)');
  const board = await fixture(page);
  const id = board.ids['Review this']!;
  const row = await taskRow(page, board.headers, id);
  const send = await connect(page.request, board.headers, board.projectId);
  await reviewedPull(send, `BRD-${row?.number}`);
  await page.goto(`/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${id}`);
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane.getByRole('tab', { name: 'Links · 1' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  const handle = page.getByRole('separator', { name: 'Resize task' });
  await handle.focus();
  while (Number(await handle.getAttribute('aria-valuenow')) < 620)
    await handle.press('Shift+ArrowLeft');
  const column = pane.getByRole('complementary', { name: 'Task sidebar' });
  await expect(column.getByRole('region', { name: 'GitHub' })).toBeVisible();
  await expect(column.getByRole('heading', { name: 'Pull requests' })).toBeVisible();
  await expect(pane.getByRole('tab', { name: /^Links/ })).toHaveCount(0);
  await expect
    .poll(() => column.evaluate((element) => getComputedStyle(element).opacity))
    .toBe('1');
  await column.getByRole('button', { name: 'Link to GitHub', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Link to GitHub', exact: true });
  await expect(panel.getByRole('combobox', { name: 'Find on GitHub' })).toBeFocused();
  await page.screenshot({ path: test.info().outputPath('side-column.png') });
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(column.getByRole('button', { name: 'Link to GitHub', exact: true })).toBeFocused();
});

// Only the development server has the prototype.
test('the prototype board shows no GitHub marks', { tag: '@development' }, async ({ page }) => {
  await page.goto('/prototype/board');
  await expect(page.getByRole('article').first()).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.locator('[data-github-mark]')).toHaveCount(0);
});
