import { randomUUID } from 'node:crypto';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { finger } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, shapeRows, signUp } from './helpers';

// The Activity page (THR-267): unread activity folded per task beside the open task, catching
// up and muting from the list, and the workspace's whole log with its filters. An agent writing
// through the person's own token is someone else's activity (ADR 0023).

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  const projects: Record<string, string> = {};
  const taskIds: Record<string, string> = {};
  for (const [index, [name, key, titles]] of (
    [
      ['Inbox', 'INB', ['Answer the agent', 'Second thread']],
      ['Ops', 'OPS', ['Deploy the release']],
    ] as const
  ).entries()) {
    const projectId = randomUUID();
    projects[key] = projectId;
    const statuses = STARTER_STATUSES.map((status) => ({
      ...status,
      id: randomUUID(),
      position: 'a0',
      isDefault: true,
    }));
    await post('/api/projects', {
      id: projectId,
      workspaceId,
      name,
      key,
      color: index === 0 ? 'teal' : 'amber',
      icon: null,
      position: `a${index}`,
      statuses,
    });
    for (const [n, title] of titles.entries()) {
      const id = randomUUID();
      taskIds[`${key}-${n + 1}`] = id;
      await post('/api/tasks', {
        id,
        projectId,
        title,
        statusId: statuses.find((status) => status.category === 'active')!.id,
        parentId: null,
        position: `a${n}`,
        description: null,
        descriptionVersion: null,
      });
    }
  }
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  const unread = async () =>
    (await shapeRows(page.request, 'notifications', account.headers))
      .filter(
        (row) =>
          row.read_at === null ||
          Date.parse(String(row.last_event_at)) > Date.parse(String(row.read_at)),
      )
      .map((row) => String(row.task_id))
      .sort();
  const settings = async () =>
    (await page.request.get('/api/notifications/settings', { headers: account.headers })).json();
  return { account, workspaceId, projects, taskIds, token, unread, settings };
}

async function agentComments(token: string, comments: [task: string, text: string][]) {
  const agent = await connectMcp(token, 'Throw activity page test');
  for (const [task, body] of comments) {
    const result = await agent.callTool({ name: 'add_comment', arguments: { task, body } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  }
  await agent.close();
}

/** Waits for the device to hold every notification the server has made. */
async function deviceHolds(page: Page, count: number) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { notificationsCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          return notificationsCollection.size;
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(count);
}

/** A comment as the task shows it, not as an Activity card quotes it (THR-289). */
const inTask = (page: Page, text: string) =>
  page.getByText(text).and(page.locator(':not([data-activity-quote])'));

const row = (page: Page, label: string) =>
  page.locator('[data-activity-row]').filter({ has: page.getByRole('button', { name: label }) });

test('folds unread activity per task and opens it in place, reading it', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'Picked this up.'],
    ['INB-1', 'Halfway there.'],
    ['INB-2', 'And this one.'],
  ]);
  await expect
    .poll(f.unread, { timeout: APP_LOAD_TIMEOUT })
    .toEqual([f.taskIds['INB-1'], f.taskIds['INB-2']].sort());

  await page.goto(`/w/${f.workspaceId}/activity`);
  await expect(page.getByRole('tab', { name: 'Unread' })).toHaveAttribute('aria-selected', 'true', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await deviceHolds(page, 2);
  // One card per task, the latest first, each of its comments quoted.
  const first = row(page, 'INB-1 Answer the agent');
  await expect(page.locator('[data-activity-row] > button')).toHaveText([
    /INB-2.*Second thread/,
    /INB-1.*Answer the agent/,
  ]);
  await expect(first.locator('[data-activity-quote]')).toHaveText([
    'Halfway there.',
    'Picked this up.',
  ]);
  await expect(first).toContainText('Throw Orchestrator');
  if (!isMobile)
    await expect(page.locator('[data-rail-activity] [data-unread-count]')).toHaveText('2');

  await first.getByRole('button', { name: 'INB-1 Answer the agent' }).click();
  await expect(inTask(page, 'Halfway there.')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(page).toHaveURL(new RegExp(`task=${f.taskIds['INB-1']}`));
  // Opening the task read it, here and on the server; the other stays unread.
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['INB-2']]);
  if (!isMobile) {
    // Beside the list, which keeps the opened row, read, while it is open.
    await expect(first).toBeVisible();
    await expect(first).not.toHaveAttribute('data-unread');
    await expect(page.locator('[data-rail-activity] [data-unread-count]')).toHaveText('1');
    await expect(page.getByRole('button', { name: 'Show on the Inbox board' })).toBeVisible();
  }
  // Back returns to Activity, on the tab it was on.
  await page.getByRole('button', { name: 'Back to Activity' }).click();
  await expect(page).not.toHaveURL(/task=/);
  await expect(page).toHaveURL(new RegExp(`/w/${f.workspaceId}/activity`));
  await expect(page.getByRole('tab', { name: 'Unread' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-activity-row] > button')).toHaveText([/INB-2.*Second thread/]);
});

test('a phone pulls Activity down for the switcher, whose bell goes to Activity', async ({
  page,
  isMobile,
}, info) => {
  test.skip(!isMobile, 'The switcher and its pull are the phone’s.');
  const f = await fixture(page);
  await agentComments(f.token, [['INB-1', 'Picked this up.']]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['INB-1']]);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 1);
  const switcher = page.getByRole('dialog', { name: 'Projects', exact: true });
  const bell = switcher.getByRole('button', { name: 'Activity', exact: true });

  // A pull down from the list's top opens the switcher, as from a board's.
  const list = (await row(page, 'INB-1 Answer the agent').boundingBox())!;
  const touch = await finger(page);
  const from = { x: list.x + list.width / 2, y: list.y + list.height / 2 };
  await touch.press(from, 30);
  await touch.move({ x: from.x, y: from.y + 180 }, 240);
  await touch.lift();
  await expect(switcher).toBeVisible();
  await expect(bell).toHaveAttribute('aria-current', 'page');
  await expect(bell.locator('[data-unread-count]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('switcher.png') });

  // Away from Activity, the bell counts what is unread and goes back to it.
  await switcher.getByRole('button', { name: 'All projects' }).click();
  await expect(switcher).toHaveCount(0);
  await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
  await expect(bell).not.toHaveAttribute('aria-current');
  await expect(bell.locator('[data-unread-count]')).toHaveText('1');
  await bell.click();
  await expect(page).toHaveURL(new RegExp(`/w/${f.workspaceId}/activity`));
  await expect(switcher).toHaveCount(0);

  // The filters page, padded as the drawer's other pages are.
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const all = page.getByRole('button', { name: 'All projects', pressed: true });
  await expect(all).toBeVisible();
  const page_ = (await page.locator('section[data-drawer][data-page]').boundingBox())!;
  expect((await all.boundingBox())!.x - page_.x).toBeGreaterThanOrEqual(16);
  await page.screenshot({ path: info.outputPath('filters.png') });
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(all).toHaveCount(0);

  // On a short screen the page scrolls to its last filter.
  await page.getByRole('tab', { name: 'All' }).click();
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 480 });
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('group', { name: 'Kind' }).getByRole('button', { name: 'Other' }).click();
  await expect(page).toHaveURL(/kind=other/);
});

test('closing a task keeps the filters changed beside it', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The filters sit beside the task only on a desktop');
  const f = await fixture(page);
  await agentComments(f.token, [['OPS-1', 'Rolled out.']]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(1);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 1);
  await page.getByRole('button', { name: 'OPS-1 Deploy the release' }).click();
  await expect(inTask(page, 'Rolled out.')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('tab', { name: 'All' }).click();
  await expect(page).toHaveURL(/tab=all.*task=|task=.*tab=all/);
  await page.getByRole('button', { name: 'Back to Activity' }).click();
  await expect(page).not.toHaveURL(/task=/);
  await expect(page).toHaveURL(/tab=all/);
  await expect(page.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
});

test('shows a task on its board from Activity', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The pane’s board button is the same control on a phone’s task screen');
  const f = await fixture(page);
  await agentComments(f.token, [['OPS-1', 'Rolled out.']]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(1);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 1);
  await page.getByRole('button', { name: 'OPS-1 Deploy the release' }).click();
  await page.getByRole('button', { name: 'Show on the Ops board' }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${f.projects.OPS}.*task=${f.taskIds['OPS-1']}`), {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(inTask(page, 'Rolled out.')).toBeVisible();
});

test('catches up from the list, and mutes a project from a row', async ({ page }) => {
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'First.'],
    ['OPS-1', 'Second.'],
  ]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);
  // Caught up in one project, the other's activity stays unread.
  await page.goto(`/w/${f.workspaceId}/activity?project=${f.projects.INB}`);
  await deviceHolds(page, 2);
  await expect(page.locator('[data-activity-row] > button')).toHaveText([/INB-1/]);
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByRole('heading', { name: 'You’re all caught up' })).toBeVisible();
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['OPS-1']]);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await expect(page.locator('[data-activity-row] > button')).toHaveText([/OPS-1/], {
    timeout: APP_LOAD_TIMEOUT,
  });

  await row(page, 'OPS-1 Deploy the release')
    .getByRole('button', { name: 'More for OPS-1' })
    .click();
  await page.getByRole('menuitem', { name: 'Mute Ops' }).click();
  await expect(page.getByText('Ops muted')).toBeVisible();
  await expect
    .poll(f.settings, { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ mutedProjectIds: [f.projects.OPS] });

  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByRole('heading', { name: 'You’re all caught up' })).toBeVisible();
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([]);
  // The Mark all read leaves comment reads alone, as the reader has not asked for them.
  expect(await shapeRows(page.request, 'comment-reads', f.account.headers)).toEqual([]);
});

test('All shows the workspace’s log, filtered by kind and actor', async ({ page, isMobile }) => {
  const f = await fixture(page);
  await agentComments(f.token, [['INB-1', 'An agent’s note.']]);
  await page.goto(`/w/${f.workspaceId}/activity?tab=all`);
  const items = page.locator('[data-activity-item]');
  await expect(items.filter({ hasText: 'An agent’s note.' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.locator('[data-activity-day]').first()).toHaveAttribute('aria-label', 'Today');
  // The tasks created by the reader are their own activity, which All keeps.
  await expect(
    page
      .locator('[data-activity-card]')
      .filter({ hasText: 'Deploy the release' })
      .locator('[data-activity-item][data-actor="you"]'),
  ).toBeVisible();

  const choose = async (filter: 'Kind' | 'Actor', option: string) => {
    if (isMobile) {
      await page.getByRole('button', { name: /^Filters/ }).click();
      await page.getByRole('group', { name: filter }).getByRole('button', { name: option }).click();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('group', { name: filter })).toBeHidden();
    } else {
      await page.locator(`[data-activity-filter="${filter.toLowerCase()}"]`).click();
      await page.getByRole('menuitemradio', { name: option }).click();
      await expect(page.getByRole('menu')).toBeHidden();
    }
  };
  await choose('Kind', 'Comments');
  await expect(page).toHaveURL(/kind=comments/);
  await expect(items).toHaveCount(1);
  await expect(items.first()).toHaveAttribute('data-activity-kind', 'comments');

  await choose('Kind', 'All changes');
  await choose('Actor', 'You');
  await expect(items.first()).toBeVisible();
  for (const actor of await items.evaluateAll((rows) =>
    rows.map((item) => item.getAttribute('data-actor')),
  ))
    expect(actor).toBe('you');
  await choose('Actor', 'Agents');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('An agent’s note.');
});

test('the command palette goes to Activity', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The palette’s results are the same list on a phone');
  const f = await fixture(page);
  // Away from a board, where Ctrl+K searches the board instead.
  await page.goto(`/w/${f.workspaceId}/trash`);
  await expect(page.getByRole('heading', { name: 'Personal', level: 1 })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByRole('combobox', { name: /^Search tasks/ });
  await expect(input).toBeFocused();
  await input.fill('activ');
  await page.getByRole('option', { name: /Activity/ }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${f.workspaceId}/activity`));
  await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
});

// The sidebar (THR-280): Activity out of the rail beside a board, where the window has room.
test.describe('the Activity sidebar', () => {
  test.skip(({ isMobile }) => isMobile, 'A phone has the page, from its switcher.');
  test.use({ viewport: { width: 1600, height: 900 } });

  const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Activity' });
  const toggle = (page: Page) => page.locator('[data-rail-activity]');

  test('opens beside a board, opening tasks in place and on their own boards', async ({
    page,
  }, info) => {
    const f = await fixture(page);
    await agentComments(f.token, [
      ['INB-1', 'Picked this up.'],
      ['INB-2', 'And this one.'],
      ['OPS-1', 'Rolled out.'],
    ]);
    await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(3);
    await page.goto(`/w/${f.workspaceId}/p/${f.projects.INB}`);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false', {
      timeout: APP_LOAD_TIMEOUT,
    });
    await deviceHolds(page, 3);

    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    const side = sidebar(page);
    await expect(side).toBeVisible();
    await expect(side.getByRole('tab', { name: 'Unread' })).toBeFocused();
    // The board stays; the sidebar takes its room from it.
    await expect(page).toHaveURL(new RegExp(`/p/${f.projects.INB}`));
    await expect(side.locator('[data-activity-row][data-compact] > button')).toHaveText([
      /OPS-1.*Deploy the release.*Rolled out\./,
      /INB-2.*Second thread.*And this one\./,
      /INB-1.*Answer the agent.*Picked this up\./,
    ]);
    // Its actions wait for the pointer.
    const first = side.locator(`[data-activity-row="${f.taskIds['INB-1']}"]`);
    await expect(first.locator('[data-row-actions]')).toHaveCSS('opacity', '0');
    await first.hover();
    await expect(first.locator('[data-row-actions]')).toHaveCSS('opacity', '1');

    // A task of the board in view opens in its pane, beside the sidebar, and reads it.
    await side.getByRole('button', { name: 'INB-1 Answer the agent' }).click();
    await expect(inTask(page, 'Picked this up.')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(page).toHaveURL(new RegExp(`/p/${f.projects.INB}.*task=${f.taskIds['INB-1']}`));
    await expect
      .poll(f.unread, { timeout: APP_LOAD_TIMEOUT })
      .toEqual([f.taskIds['INB-2'], f.taskIds['OPS-1']].sort());
    // The row opened stays, read, while it is open.
    await expect(first).toBeVisible();
    await expect(first).not.toHaveAttribute('data-unread');
    await expect(first.getByRole('button', { name: 'INB-1 Answer the agent' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await page.mouse.move(800, 450);
    await page.screenshot({ path: info.outputPath('sidebar-light.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: info.outputPath('sidebar-dark.png') });
    await page.emulateMedia({ colorScheme: 'light' });

    // Another project's task opens on its own board, the sidebar still open.
    await side.getByRole('button', { name: 'OPS-1 Deploy the release' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${f.projects.OPS}.*task=${f.taskIds['OPS-1']}`), {
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(inTask(page, 'Rolled out.')).toBeVisible();
    await expect(side).toBeVisible();
    await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['INB-2']]);

    // Escape closes it and hands focus back to the rail.
    await side.getByRole('tab', { name: 'Unread' }).focus();
    await page.keyboard.press('Escape');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle(page)).toBeFocused();
    await expect(side).toHaveCount(0);
    // The task stayed open: the Escape was the sidebar's.
    await expect(inTask(page, 'Rolled out.')).toBeVisible();
  });

  test('takes turns with the board’s search, and opens the full page', async ({ page }) => {
    const f = await fixture(page);
    await page.goto(`/w/${f.workspaceId}/board`);
    const railSearch = page.getByRole('button', { name: 'Search', exact: true });
    await expect(railSearch).toHaveAttribute('aria-expanded', 'false', {
      timeout: APP_LOAD_TIMEOUT,
    });
    const search = page.getByRole('search', { name: 'Search the board', exact: true });

    await railSearch.click();
    await expect(search).toBeVisible();
    await expect(search).toHaveAttribute('data-docked');
    await page.keyboard.type('deploy');
    const column = page.locator('[data-column]').first();
    const left = async () => (await column.boundingBox())?.x ?? -1;
    // offsetWidth rounds to 376 while the board can still be moving.
    await expect
      .poll(() =>
        search.evaluate((el) => el.parentElement?.parentElement?.getBoundingClientRect().width),
      )
      .toBe(376);
    const columnLeft = await left();
    const stays = async () => expect(Math.abs((await left()) - columnLeft)).toBeLessThanOrEqual(1);
    // Opening Activity folds search away, keeping what it typed. It takes search's column as it
    // stands, so the board beside them stays where it is.
    await toggle(page).click();
    await expect(sidebar(page)).toBeVisible();
    await expect(search).toHaveCount(0);
    await expect(railSearch).toHaveAttribute('aria-expanded', 'false');
    await stays();
    // And opening search again shuts Activity, docked in the same column.
    await railSearch.click();
    await expect(search).toBeVisible();
    await expect(search).toHaveAttribute('data-docked');
    await stays();
    await expect(page.getByRole('searchbox', { name: 'Search tasks' })).toHaveValue('deploy');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(sidebar(page)).toHaveCount(0);

    // The full page takes the sidebar's tab and filters, and the sidebar's place.
    await toggle(page).click();
    await sidebar(page).getByRole('tab', { name: 'All' }).click();
    await sidebar(page).locator('[data-activity-filter="kind"]').click();
    await page.getByRole('menuitemradio', { name: 'Status' }).click();
    await sidebar(page).getByRole('button', { name: 'Open full page' }).click();
    await expect(page).toHaveURL(new RegExp(`/w/${f.workspaceId}/activity\\?.*tab=all`), {
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(page).toHaveURL(/kind=status/);
    await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
    await expect(sidebar(page)).toHaveCount(0);
    // It grew into the page rather than sliding shut beside it.
    expect(
      await page
        .locator('[data-activity-sidebar]')
        .evaluate((el) => el.getBoundingClientRect().width),
    ).toBe(0);
    // On the page, the rail's Activity is where it is, not a toggle.
    await expect(toggle(page)).toHaveAttribute('aria-current', 'page');
    await expect(toggle(page)).not.toHaveAttribute('aria-expanded');
  });

  test('a narrow window goes to the page instead', async ({ page }) => {
    const f = await fixture(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/w/${f.workspaceId}/p/${f.projects.INB}`);
    await expect(toggle(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(toggle(page)).not.toHaveAttribute('aria-expanded');
    await toggle(page).click();
    await expect(page).toHaveURL(new RegExp(`/w/${f.workspaceId}/activity`));
    await expect(sidebar(page)).toHaveCount(0);
  });
});
