import { randomUUID } from 'node:crypto';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { finger } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, shapeRows, signUp, waitForCommentsSync } from './helpers';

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

/**
 * Waits for the device to hold every notification the server has made, and the comments they
 * tell of, whose stream opens last.
 */
async function deviceHolds(page: Page, count: number) {
  await waitForCommentsSync(page);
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

  // A mouse's actions float in over the card's head once it rests on the card.
  await row(page, 'OPS-1 Deploy the release').hover();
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
  await waitForCommentsSync(page);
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

test('All folds a hand’s burst on a task into one card, as it happened, or by task', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'Started on it.'],
    ['INB-1', 'Still going.'],
    ['INB-2', 'Something else.'],
    ['INB-1', 'Back to it.'],
  ]);
  await page.goto(`/w/${f.workspaceId}/activity?tab=all`);
  await waitForCommentsSync(page);
  const cards = page.locator('[data-activity-card]');
  await expect(cards.filter({ hasText: 'Back to it.' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  // Newest first: INB-1's latest, INB-2 between, then INB-1's earlier burst as one card.
  const told = await cards.evaluateAll((all) =>
    all.slice(0, 3).map((card) => ({
      task: card.getAttribute('data-activity-card'),
      quotes: [...card.querySelectorAll('[data-activity-quote]')].map((q) => q.textContent),
      bylines: [...card.querySelectorAll('[data-card-byline]')].map((b) =>
        b.textContent?.replace(/\s+·.*$/, ''),
      ),
    })),
  );
  expect(told).toEqual([
    { task: f.taskIds['INB-1'], quotes: ['Back to it.'], bylines: ['Throw Orchestrator'] },
    { task: f.taskIds['INB-2'], quotes: ['Something else.'], bylines: ['Throw Orchestrator'] },
    {
      task: f.taskIds['INB-1'],
      quotes: ['Still going.', 'Started on it.'],
      bylines: ['Throw Orchestrator'],
    },
  ]);

  // By task, remembered on the device: each task's changes of the day on one card.
  if (isMobile) {
    await page.getByRole('button', { name: /^Filters/ }).click();
    await page
      .getByRole('group', { name: 'Group' })
      .getByRole('button', { name: 'By task' })
      .click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('group', { name: 'Group' })).toBeHidden();
  } else {
    await page.locator('[data-activity-filter="group"]').click();
    await page.getByRole('menuitemradio', { name: 'By task' }).click();
    await expect(page.getByRole('menu')).toBeHidden();
  }
  const inbox = cards.filter({ hasText: 'Back to it.' });
  // With the reader's own creation of the task on it, each line names its hand.
  const byTask = [/^Throw Orchestrator · Back to it\.$/, /Still going\.$/, /Started on it\.$/];
  await expect(inbox.locator('[data-activity-quote]')).toHaveText(byTask);
  await expect(cards.filter({ hasText: 'Something else.' })).toHaveCount(1);
  await page.reload();
  await waitForCommentsSync(page);
  await expect(inbox.locator('[data-activity-quote]')).toHaveText(byTask, {
    timeout: APP_LOAD_TIMEOUT,
  });
});

type CardFrame = {
  t: number;
  heading: boolean;
  screen: boolean;
  rows: { id: string; x: number; top: number; height: number; opacity: number }[];
};

/**
 * Waits until the Unread cards have stood still for a few frames, and returns where they rest,
 * measured on the last of them. Sizes count as well as places: when the cards grow as late
 * content renders, the card below starts its layout animation from where it was drawn, so on
 * that frame only the heights tell that anything moved.
 */
async function settleCards(page: Page) {
  return page.evaluate(
    () =>
      new Promise<CardFrame['rows']>((resolve) => {
        let last = '';
        let still = 0;
        const check = () => {
          const rows = [...document.querySelectorAll<HTMLElement>('[data-activity-row]')].map(
            (row) => {
              const item = row.closest('li')!;
              const box = item.getBoundingClientRect();
              return {
                id: row.dataset.activityRow!,
                x: row.getBoundingClientRect().left,
                top: box.top,
                height: box.height,
                opacity: Number(getComputedStyle(item).opacity),
              };
            },
          );
          const places = JSON.stringify(rows);
          still = places === last ? still + 1 : 0;
          last = places;
          if (still >= 10) resolve(rows);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
  );
}

/**
 * Records where each Unread card is drawn on every frame from now, until `stopCards`, once the
 * cards have come to rest (a card growing as its changes load moves those below it).
 */
async function sampleCards(page: Page) {
  await settleCards(page);
  await page.evaluate(() => {
    const record = window as unknown as { cardFrames: unknown[]; sampling: boolean };
    record.cardFrames = [];
    record.sampling = true;
    const step = () => {
      record.cardFrames.push({
        t: performance.now(),
        heading: [...document.querySelectorAll('h2, h3')].some(
          (heading) => heading.textContent === 'You’re all caught up',
        ),
        screen: document.querySelector('[data-task-screen]') !== null,
        rows: [...document.querySelectorAll<HTMLElement>('[data-activity-row]')].map((row) => {
          const item = row.closest('li')!.getBoundingClientRect();
          return {
            id: row.dataset.activityRow!,
            x: row.getBoundingClientRect().left,
            top: item.top,
            height: item.height,
            opacity: Number(getComputedStyle(row.closest('li')!).opacity),
          };
        }),
      });
      if (record.sampling) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

async function stopCards(page: Page) {
  return page.evaluate(() => {
    const record = window as unknown as { cardFrames: CardFrame[]; sampling: boolean };
    record.sampling = false;
    return record.cardFrames;
  });
}

const rowIn = (frame: Pick<CardFrame, 'rows'>, id: string) =>
  frame.rows.find((row) => row.id === id);

test('a card read slides off before the list closes over it, and all of them in turn', async ({
  page,
}) => {
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'Oldest.'],
    ['INB-2', 'Middle.'],
    ['OPS-1', 'Newest.'],
  ]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(3);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 3);
  await expect(page.locator('[data-activity-row] > button')).toHaveText([
    /OPS-1/,
    /INB-2/,
    /INB-1/,
  ]);
  const [newest, middle, oldest] = [f.taskIds['OPS-1']!, f.taskIds['INB-2']!, f.taskIds['INB-1']!];

  await row(page, 'INB-2 Second thread').hover();
  await sampleCards(page);
  await page.getByRole('button', { name: 'Mark INB-2 read' }).click();
  // Gone from the page, not only from the accessibility tree, which leaves it (inert) as it
  // sets off.
  await expect(page.locator(`[data-activity-row="${middle}"]`)).toHaveCount(0);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);
  const rest = await settleCards(page);
  let frames = await stopCards(page);
  const startX = rowIn(frames[0]!, middle)!.x;
  // It slid out sideways and faded, drawn on its way across…
  const sliding = frames.filter((frame) => {
    const card = rowIn(frame, middle);
    return card && card.x > startX + 20 && card.opacity < 1 && card.opacity > 0;
  });
  expect(sliding.length).toBeGreaterThan(2);
  // …while the card below held its place under it until it had mostly gone (and `rest` shows it
  // then rose). Its place is measured from the read card, not the page: a phone's header says
  // "Saving…" while the read is sent, which moves the whole list down and back up.
  const below = (frame: CardFrame) => rowIn(frame, oldest)!.top - rowIn(frame, middle)!.top;
  const leaving = sliding.filter((frame) => rowIn(frame, middle)!.opacity > 0.5);
  expect(leaving.length).toBeGreaterThan(0);
  for (const frame of leaving) expect(Math.abs(below(frame) - below(frames[0]!))).toBeLessThan(1);
  // No gap is left: the card below meets the one above once both rest (the one above may have
  // grown meanwhile, as its changes synced, and the one below then follows it down).
  const end = { rows: rest };
  expect(rowIn(end, middle)).toBeUndefined();
  const above = rowIn(end, newest)!;
  expect(Math.abs(rowIn(end, oldest)!.top - (above.top + above.height))).toBeLessThan(1);

  await sampleCards(page);
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByRole('heading', { name: 'You’re all caught up' })).toBeVisible();
  frames = await stopCards(page);
  const setOff = (id: string) =>
    frames.findIndex((frame) => {
      const card = rowIn(frame, id);
      return card !== undefined && card.x > startX + 2;
    });
  // One after another from the top, as Android's Clear all…
  expect(setOff(newest)).toBeGreaterThanOrEqual(0);
  expect(setOff(oldest)).toBeGreaterThan(setOff(newest));
  // …and the list said it was caught up only once they had all gone.
  for (const frame of frames) if (frame.heading) expect(frame.rows).toEqual([]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([]);
});

test('a phone swipes a card to read it, and a short swipe springs back', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Only a touch swipes; a mouse has Mark read.');
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'Swipe me.'],
    ['INB-2', 'Keep me.'],
  ]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 2);
  const keep = row(page, 'INB-2 Second thread');
  const swiped = row(page, 'INB-1 Answer the agent');
  await expect(swiped).toBeVisible();
  const touch = await finger(page);
  const box = (await keep.boundingBox())!;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // Short of where it reads: it springs home and reads nothing.
  await touch.press(centre, 30);
  await touch.move({ x: centre.x + 50, y: centre.y }, 200);
  await expect(keep.locator('xpath=ancestor::*[@data-swipe-read][1]')).not.toHaveAttribute(
    'data-armed',
  );
  await touch.lift();
  await expect.poll(async () => (await keep.boundingBox())?.x).toBeCloseTo(box.x, 0);
  // Upward is a scroll's, never a swipe's.
  await touch.press(centre, 30);
  await touch.move({ x: centre.x + 10, y: centre.y - 120 }, 200);
  await touch.lift();
  await expect(keep).toHaveAttribute('data-unread', '');

  const other = (await swiped.boundingBox())!;
  const start = { x: other.x + other.width / 2, y: other.y + other.height / 2 };
  await touch.press(start, 30);
  await touch.move({ x: start.x - 140, y: start.y + 4 }, 300);
  // Past where letting go reads it, the check behind it is armed.
  await expect(swiped.locator('xpath=ancestor::*[@data-swipe-read][1]')).toHaveAttribute(
    'data-armed',
    '',
  );
  await touch.lift();
  await expect(swiped).toHaveCount(0);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['INB-2']]);
  // The swipe opened nothing.
  await expect(page).not.toHaveURL(/task=/);
});

test('a phone’s read card waits for its task to close back into it, then leaves', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'A desktop keeps the list beside the task.');
  const f = await fixture(page);
  await agentComments(f.token, [
    ['INB-1', 'Read me.'],
    ['INB-2', 'Later.'],
  ]);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);
  await page.goto(`/w/${f.workspaceId}/activity`);
  await deviceHolds(page, 2);
  await row(page, 'INB-1 Answer the agent')
    .getByRole('button', { name: 'INB-1 Answer the agent' })
    .click();
  await expect(inTask(page, 'Read me.')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds['INB-2']]);

  await sampleCards(page);
  await page.getByRole('button', { name: 'Back to Activity' }).click();
  // Gone from the page: by role it is gone (inert) before it has slid anywhere.
  const id = f.taskIds['INB-1']!;
  await expect(page.locator(`[data-activity-row="${id}"]`)).toHaveCount(0);
  const frames = await stopCards(page);
  const closing = frames.findLastIndex((frame) => frame.screen);
  expect(closing).toBeGreaterThan(0);
  // While the task screen settled back, the card it lands in stayed where it was…
  for (const frame of frames.slice(0, closing + 1)) {
    const card = rowIn(frame, id);
    expect(card).toBeDefined();
    expect(card!.opacity).toBe(1);
  }
  // …and only then slid off.
  const rest = rowIn(frames[0]!, id)!;
  expect(
    frames.slice(closing + 1).some((frame) => {
      const card = rowIn(frame, id);
      return card !== undefined && card.x > rest.x + 20;
    }),
  ).toBe(true);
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
    // Too narrow for a chip each, its filters and grouping share one menu.
    await sidebar(page).locator('[data-activity-filters]').click();
    await page.locator('[data-activity-filter="changes"]').click();
    await page.getByRole('menuitemradio', { name: 'Status' }).click();
    await expect(sidebar(page).locator('[data-activity-filters]')).toHaveAccessibleName(
      'Filters, 1 on',
    );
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
