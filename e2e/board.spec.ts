import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { cardIds, fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, switcherItem, waitForCachedProject } from './helpers';
import { cutOffServer } from './server-connection';
import { newTag, tagTaskUpdate } from './tag-helpers';

async function openBacklog(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole('button', { name: /^Backlog \d+$/ }).click();
  else {
    const opener = page.getByRole('button', { name: /^Open backlog,/ });
    if (await opener.count()) await opener.click();
  }
}

async function openClosed(page: Page, isMobile: boolean) {
  await page
    .getByRole('button', { name: isMobile ? / closed\. Show closed tasks$/ : /^Open closed,/ })
    .click();
}

/**
 * A touch goes at a finger's pace whatever the page's: its moves are sent without waiting until
 * the page has handled the last one. Waiting would hold the finger still on a slow page, long
 * enough for the card under it to take a long press. `page.waitForTimeout` waits for the page too
 * while a trace is recorded, so the pace comes from a plain timer.
 */
async function pullFrom(
  page: Page,
  touch: boolean,
  target: Locator,
  dy: number,
  afterStart?: () => Promise<void>,
) {
  const box = (await target.boundingBox())!;
  // Mouse cards belong to the prototype carry engine; pull the list's empty inset instead.
  const button = await target.evaluate((element) => element instanceof HTMLButtonElement);
  const x = box.x + (touch || button ? box.width / 2 : 3);
  const y = box.y + Math.min(box.height / 2, 60);
  if (touch) {
    const session = await page.context().newCDPSession(page);
    const sent = [
      session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }),
    ];
    await afterStart?.();
    for (let step = 1; step <= 12; step++) {
      await pause(8);
      sent.push(
        session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: y + (dy * step) / 12 }],
        }),
      );
    }
    sent.push(session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }));
    await Promise.all(sent);
    await session.detach();
  } else if (afterStart) {
    // Firefox cannot synthesize native touch scrolling. Deliver just the pointer events
    // around the simulated scroll, without a mouse's native selection/autoscroll.
    const event = { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y };
    await target.dispatchEvent('pointerdown', event);
    await afterStart();
    for (let step = 1; step <= 12; step++)
      await target.dispatchEvent('pointermove', { ...event, clientY: y + (dy * step) / 12 });
    await target.dispatchEvent('pointerup', { ...event, clientY: y + dy });
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await afterStart?.();
    await page.mouse.move(x, y + dy, { steps: 12 });
    await page.mouse.up();
  }
}

/**
 * Scrolls a list once an earlier swipe's fling has stopped. A programmatic scroll does not
 * end a fling, which would otherwise carry the list on to an edge before the next gesture.
 */
async function scrollListTo(scroller: Locator, position: { top: number } | { fromBottom: number }) {
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) =>
          new Promise<boolean>((resolve) => {
            const top = element.scrollTop;
            setTimeout(() => resolve(element.scrollTop === top), 100);
          }),
      ),
    )
    .toBe(true);
  await scroller.evaluate(
    (element, at) =>
      element.scrollTo(
        0,
        'top' in at ? at.top : element.scrollHeight - element.clientHeight - at.fromBottom,
      ),
    position,
  );
}

/** The Closed page opens at the drawer's half height (ADR 0009). */
async function atHalfPage(drawer: Locator) {
  await expect(drawer).toHaveAttribute('data-page-height', 'half');
  await expect
    .poll(() =>
      drawer.evaluate((element) => {
        const half =
          parseFloat(getComputedStyle(element).top) + Math.round(element.offsetHeight * 0.42);
        return Math.abs(element.getBoundingClientRect().top - half);
      }),
    )
    .toBeLessThan(3);
}

async function atDetent(drawer: Locator, detent: 'full' | 'half' | 'closed') {
  await expect(drawer).toHaveAttribute('data-detent', detent);
  await expect
    .poll(() =>
      drawer.evaluate((element, value) => {
        const top = parseFloat(getComputedStyle(element).top);
        const header = element.children[1] as HTMLElement;
        const offset =
          value === 'full'
            ? 0
            : value === 'half'
              ? Math.round(element.clientHeight * 0.42)
              : element.clientHeight - header.offsetHeight;
        return Math.abs(element.getBoundingClientRect().y - top - offset);
      }, detent),
    )
    .toBeLessThan(3);
}

/** The title of quick capture's card, which a phone's create button opens above the dock. */
function captureTitle(page: Page) {
  return page
    .getByRole('dialog', { name: 'New task', exact: true })
    .getByRole('textbox', { name: 'Task title' });
}

test('real tasks occupy their ordered columns, mixed backlog and closed rail or sheet', async ({
  page,
  isMobile,
}) => {
  const { ids } = await fixture(page);
  await expect
    .poll(() => cardIds(page, 'Build'))
    .toEqual(
      ['Board parent', 'Earlier position', 'Later position', 'Low priority'].map(
        (title) => ids[title],
      ),
    );
  await expect.poll(() => cardIds(page, 'Review')).toEqual([ids['Review this']]);
  if (isMobile) {
    await page
      .getByRole('navigation', { name: 'Columns' })
      .getByRole('button', { name: 'Review, 1 task', exact: true })
      .click();
    await expect(
      page.getByRole('heading', { level: 2, name: 'Review', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('article', { name: /Review this$/ })).toBeInViewport();
    await page
      .getByRole('navigation', { name: 'Columns' })
      .getByRole('button', { name: /^Build, \d+ tasks?$/ })
      .click();
  }
  await openBacklog(page, isMobile);
  await expect
    .poll(() => cardIds(page, 'Backlog tasks'))
    .toEqual([ids['Planned first'], ids['Idea for later']]);
  const backlog = isMobile
    ? page.getByRole('region', { name: 'Backlog', exact: true })
    : page.getByRole('complementary', { name: 'Backlog', exact: true });
  await backlog.getByRole('button', { name: 'Ideas', exact: true }).click();
  await expect.poll(() => cardIds(page, 'Backlog tasks')).toEqual([ids['Idea for later']]);
  if (isMobile) await backlog.getByRole('button', { name: /^Backlog \d+$/ }).click();
  else await backlog.getByRole('button', { name: 'Close backlog' }).click();
  await openClosed(page, isMobile);
  const closed = isMobile
    ? page.getByRole('dialog', { name: 'Closed', exact: true })
    : page.getByRole('complementary', { name: 'Closed', exact: true });
  await expect(closed.getByRole('article')).toHaveCount(2);
  await expect(closed.getByRole('article').first()).toHaveAttribute(
    'data-card-id',
    ids['Cancelled work']!,
  );
  await closed.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(closed.getByRole('article')).toHaveCount(1);
  await expect(closed.getByRole('article')).toHaveAttribute('data-card-id', ids.Finished!);
});

test('subtasks change status in place and tasks open beside the board or full screen', async ({
  page,
  isMobile,
}) => {
  const account = await fixture(page);
  // Still open, so finishing the other does not complete the parent.
  await account.add('Subtask for later', 'Ideas', 3, 'a2', account.ids['Board parent']);
  await page.getByRole('button', { name: '1 of 3 subtasks done' }).click();
  await page.getByRole('button', { name: 'Status: Build. Change', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: '2 of 3 subtasks done' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect
    .poll(
      async () =>
        (await shapeRows(page.request, 'tasks', account.headers)).find(
          (task) => task.id === account.ids['Subtask in progress'],
        )?.status_id,
    )
    .toBe(account.status('Done'));
  await page.getByRole('button', { name: 'Subtask in progress', exact: true }).click();
  const pane = page.getByRole(isMobile ? 'dialog' : 'region', { name: 'Task', exact: true });
  await expect(pane).toBeVisible();
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue(
    'Subtask in progress',
  );
  const box = await pane.boundingBox();
  if (!box) throw new Error('Task has no bounds');
  const viewport = page.viewportSize()!;
  if (isMobile) expect(box.width).toBe(viewport.width);
  else expect(box.width).toBeLessThan(viewport.width * 0.65);
  await page.getByRole('button', { name: 'Back to the board', exact: true }).click();
  await expect(pane).toHaveCount(0);
  await page.getByRole('article', { name: /Board parent$/ }).focus();
  await page.keyboard.press('Enter');
  await expect(pane).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pane).toHaveCount(0);
});

test('a task created offline appears immediately, survives reload and gains its number on sync', async ({
  page,
  isMobile,
}) => {
  test.setTimeout(120_000);
  const account = await fixture(page, true);
  // Readiness can precede a later API-created row's disk commit. Verify the fixture in
  // SQLite before disconnecting, so the reload tests the offline task, not setup timing.
  await page.evaluate(async () => {
    const { projectsCollection, statusesCollection } = await import(
      /* @vite-ignore */ '/src/lib/collections.ts'
    );
    await Promise.all([projectsCollection.preload(), statusesCollection.preload()]);
  });
  await expect
    .poll(() =>
      page.evaluate(
        async ({ projectId, workspaceId }) => {
          const { projectsCollection, statusesCollection, workspacesCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          const [projects, statuses, workspaces] = await Promise.all([
            projectsCollection.config.persistence.adapter.loadSubset('projects', {}),
            statusesCollection.config.persistence.adapter.loadSubset('statuses', {}),
            workspacesCollection.config.persistence.adapter.loadSubset('workspaces', {}),
          ]);
          return (
            projects.some((row: { key: string }) => row.key === projectId) &&
            workspaces.some((row: { key: string }) => row.key === workspaceId) &&
            statuses.filter(
              (row: { value: { projectId: string } }) => row.value.projectId === projectId,
            ).length === 6
          );
        },
        { projectId: account.projectId, workspaceId: account.workspaceId },
      ),
    )
    .toBe(true);
  await expect(page.locator('[aria-busy="false"]')).toBeVisible();
  await waitForCachedProject(page, account.projectId, [account.status('Build')]);
  const server = await cutOffServer(page);
  await page
    .getByRole('button', { name: isMobile ? 'New task' : 'Add task to Build', exact: true })
    .click();
  if (isMobile) {
    // The card opens on its title, so the keyboard rises with it, and submitting stays on the board.
    const capture = captureTitle(page);
    await expect(capture).toBeFocused();
    await capture.fill('Written without a connection');
    await capture.press('Enter');
  } else {
    const pane = page.getByRole('region', { name: 'Task', exact: true });
    const title = pane.getByRole('textbox', { name: 'Task title' });
    await expect(title).toBeFocused();
    await title.fill('Written without a connection');
    await title.press('Enter');
    await expect(pane).toContainText('Pending');
    await page.getByRole('button', { name: 'Back to the board', exact: true }).click();
  }
  const card = page.getByRole('article', {
    name: 'Pending Written without a connection',
    exact: true,
  });
  await expect(card).toBeVisible();
  await expect(page.getByRole('status')).toContainText('unsaved', { timeout: 40_000 });
  await page.reload();
  await expect(card).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await server.up();
  await expect(
    page.getByRole('article', { name: 'BRD-1 Written without a connection', exact: true }),
  ).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () =>
      (await shapeRows(page.request, 'tasks', account.headers)).map(
        ({ title, number, status_id }) => ({ title, number, status_id }),
      ),
    )
    .toEqual([
      { title: 'Written without a connection', number: '1', status_id: account.status('Build') },
    ]);
});

// A production build has no prototype.
test('prototype board settings opens in the drawer on a phone and in a panel held to the window on desktop', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  const height = 568;
  await page.setViewportSize({ width: isMobile ? 320 : 1024, height });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/prototype/board');
  const trigger = page.getByRole('button', { name: 'Board settings', exact: true });
  const settings = page.getByRole('dialog', { name: 'Board settings', exact: true });
  const theme = settings.getByRole('group', { name: 'Theme', exact: true });
  if (isMobile) {
    const backlog = page.getByRole('region', { name: 'Backlog', exact: true });
    await backlog.getByRole('button', { name: /^Backlog \d+$/ }).click();
    await expect(backlog).toHaveAttribute('data-detent', 'half');
  }
  await trigger.click();
  await expect(settings).toBeVisible();
  // The drawer takes focus itself, so its close button's tooltip does not take the first Escape.
  if (isMobile) {
    await expect(settings).toBeFocused();
    // The drawer takes its new height on Motion's next frame, before it paints; a read straight
    // after focus moves can come first, so wait for it to come to rest at full height.
    await expect.poll(async () => (await settings.boundingBox())?.y ?? Infinity).toBeLessThan(24);
  } else {
    // Radix mounts the popover above the window (`translate(0, -200%)`) until Floating UI has
    // measured it; it is visible to the test before it is placed, so wait for the placement.
    await expect(settings).toBeInViewport({ ratio: 1 });
  }
  const bounds = await settings.boundingBox();
  if (!bounds) throw new Error('Board settings has no bounds');
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(isMobile ? 320 : 1024);
  if (isMobile) {
    // The drawer, raised to full height in place of the backlog.
    expect(bounds.y).toBeLessThan(24);
    await expect(page.getByRole('region', { name: 'Backlog', exact: true })).toHaveCount(0);
    await expect(settings).toHaveAttribute('data-page', 'settings');
  }
  for (const name of ['Dark', 'Light']) {
    const option = theme.getByRole('button', { name, exact: true });
    await option.scrollIntoViewIfNeeded();
    await expect(option).toBeInViewport();
    await option.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', name.toLowerCase());
  }
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(trigger).toBeFocused();
  if (isMobile) {
    // Closing a page returns the drawer to what it showed, at the height it was.
    await expect(page.getByRole('region', { name: 'Backlog', exact: true })).toHaveAttribute(
      'data-detent',
      'half',
    );
    await trigger.click();
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
});

test('rails, galleries, board settings and the phone tray keep their distinct layouts', async ({
  page,
  isMobile,
  browserName,
}) => {
  await fixture(page);
  await expect(page.getByRole('button', { name: 'Board settings', exact: true })).toHaveCount(0);
  const openSettings = async () => {
    if (isMobile) {
      await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
      await (await switcherItem(page, 'Settings')).click();
    } else await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
  };
  const backToBoard = async () => {
    if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
    await page.getByRole('link', { name: 'Back to board', exact: true }).click();
  };
  await openSettings();
  await page.getByRole('switch', { name: 'Priority labels', exact: true }).click();
  await page.getByRole('switch', { name: 'Priority on cards', exact: true }).click();
  const backlogRail = page
    .getByRole('group', { name: 'Backlog', exact: true })
    .getByRole('button', { name: 'With board' });
  if (isMobile) {
    // A phone has no columns, side rails or overlay scrollbars for these to change.
    await expect(backlogRail).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Column backgrounds' })).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Scrollbars' })).toHaveCount(0);
  } else {
    // Scrollbars are on by default, as in Catch, and the setting reaches every page.
    const scrollbars = page.getByRole('switch', { name: 'Scrollbars', exact: true });
    await expect(scrollbars).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).not.toHaveAttribute('data-hide-scrollbars');
    await scrollbars.click();
    await expect(page.locator('html')).toHaveAttribute('data-hide-scrollbars', '');
    await backlogRail.click();
  }
  await backToBoard();
  if (!isMobile) await expect(page.locator('html')).toHaveAttribute('data-hide-scrollbars', '');
  await page.reload();
  await openSettings();
  await expect(page.getByRole('switch', { name: 'Priority labels', exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  if (!isMobile) await expect(backlogRail).toHaveAttribute('aria-pressed', 'true');
  await backToBoard();
  await openBacklog(page, isMobile);
  if (isMobile) {
    const tray = page.getByRole('region', { name: 'Backlog', exact: true });
    await expect(tray).toHaveAttribute('data-detent', 'half');
    const handle = tray.getByRole('button', { name: /^Backlog \d+$/ });
    await handle.focus();
    await page.keyboard.press('ArrowUp');
    await expect(tray).toHaveAttribute('data-detent', 'full');
    await page.getByRole('button', { name: 'New task in the backlog', exact: true }).click();
    await captureTitle(page).fill('New tray task');
    await captureTitle(page).press('Enter');
    await expect(tray.getByRole('article', { name: /New tray task$/ })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Task', exact: true })).toHaveCount(0);
    await handle.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(tray).toHaveAttribute('data-detent', 'closed');
  } else {
    const rail = page.getByRole('complementary', { name: 'Backlog', exact: true });
    await rail.getByRole('button', { name: 'Open as a gallery' }).click();
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toHaveCount(0);
    await rail.getByRole('button', { name: 'Back to a column' }).click();
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();
    await rail.getByRole('button', { name: 'Close backlog' }).click();
    await openClosed(page, false);
    await page
      .getByRole('complementary', { name: 'Closed', exact: true })
      .getByRole('button', { name: 'Open as a gallery' })
      .click();
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toHaveCount(0);
  }
  test.info().annotations.push({ type: 'browser', description: browserName });
});

test('loading resolves to an empty board and long columns scroll within the board in light, dark and reduced motion', async ({
  page,
  browser,
}, testInfo) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/shapes/tasks?**', async (route) => {
    await gate;
    await route.continue();
  });
  const account = await fixture(page, true);
  const column = page.getByRole('region', { name: 'Build', exact: true });
  await expect(column).toContainText('Loading tasks…');
  release();
  await expect(column).toContainText('Nothing here.');
  await expect(page.locator('[aria-busy="false"]')).toBeVisible();
  const { positionsBetween } = await import('../packages/shared/src/position');
  const positions = positionsBetween(null, null, 18);
  for (let index = 0; index < 18; index++) {
    const response = await page.request.post('/api/tasks', {
      headers: account.headers,
      data: {
        id: randomUUID(),
        projectId: account.projectId,
        title: `Scroll card ${index + 1}`,
        statusId: account.status('Build'),
        priority: 3,
        position: positions[index],
        parentId: null,
        description: null,
        descriptionVersion: null,
      },
    });
    expect(response.status()).toBe(201);
  }
  await expect(column.getByRole('article')).toHaveCount(18);
  const scroller = column.locator('[data-slot="scroll-area-viewport"]');
  const edges = column.locator('[data-edges]');
  await expect(edges).toHaveAttribute('data-more-bottom');
  await scroller.evaluate((element) => element.scrollTo({ top: 117 }));
  await expect(edges).toHaveAttribute('data-more-top');
  await page.screenshot({ path: testInfo.outputPath('scroll-light.png') });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: testInfo.outputPath('scroll-dark-reduced.png') });
  await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
  await expect(column.getByRole('article', { name: /Scroll card 18$/ })).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  testInfo.annotations.push({ type: 'browser version', description: browser.version() });
});

test('desktop selection sends tasks through the selection bar while retaining their priority and order', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Phone selection and the move drawer arrive with the drag engine.');
  const account = await fixture(page);
  for (const title of ['Earlier position', 'Later position'])
    await page
      .getByRole('article', { name: new RegExp(`${title}$`) })
      .click({ modifiers: ['Control'] });
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible();
  await page
    .getByRole('toolbar', { name: 'Selected tasks' })
    .getByRole('button', { name: 'Change status' })
    .click();
  await page
    .getByRole('region', { name: 'Status', exact: true })
    .locator(`[data-drop-status="${account.status('Review')}"]`)
    .click();
  await expect
    .poll(() => cardIds(page, 'Review'))
    .toEqual(
      ['Review this', 'Earlier position', 'Later position'].map((title) => account.ids[title]),
    );
  await expect
    .poll(async () =>
      (await shapeRows(page.request, 'tasks', account.headers))
        .filter(
          (task) =>
            task.id === account.ids['Earlier position'] ||
            task.id === account.ids['Later position'],
        )
        .map((task) => ({ status: task.status_id, priority: task.priority })),
    )
    .toEqual([
      { status: account.status('Review'), priority: '3' },
      { status: account.status('Review'), priority: '3' },
    ]);
});

test('phone tray responds to touch or pointer pulls between all three heights', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(
    !isMobile && browserName !== 'firefox',
    'Phone gestures; Firefox also checks the phone layout with a pointer.',
  );
  if (!isMobile) await page.setViewportSize({ width: 412, height: 915 });
  await fixture(page);
  const tray = page.getByRole('region', { name: 'Backlog', exact: true });
  const handle = tray.getByRole('button', { name: /^Backlog \d+$/ });
  if (isMobile) await handle.tap();
  else await handle.click();
  await expect(tray).toHaveAttribute('data-detent', 'half');
  const halfTop = await tray.evaluate(
    (element) =>
      parseFloat(getComputedStyle(element).top) + Math.round(element.clientHeight * 0.42),
  );
  await expect.poll(async () => Math.abs((await tray.boundingBox())!.y - halfTop)).toBeLessThan(3);
  async function pull(to: number) {
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const start = box.y + box.height / 2;
    if (isMobile) {
      const session = await page.context().newCDPSession(page);
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y: start }],
      });
      for (let step = 1; step <= 12; step++)
        await session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: start + ((to - start) * step) / 12 }],
        });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await session.detach();
    } else {
      await page.mouse.move(x, start);
      await page.mouse.down();
      await page.mouse.move(x, to, { steps: 12 });
      await page.mouse.up();
    }
  }
  await pull(20);
  await expect(tray).toHaveAttribute('data-detent', 'full');
  await expect.poll(async () => (await tray.boundingBox())!.y).toBeLessThan(10);
  await pull(page.viewportSize()!.height - 30);
  await expect(tray).toHaveAttribute('data-detent', 'closed');
  await openClosed(page, true);
  const closed = page.getByRole('dialog', { name: 'Closed', exact: true });
  await expect(closed).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(closed).toHaveCount(0);
});

test('creating from a filtered backlog uses its default status and reveals the new task', async ({
  page,
  isMobile,
}) => {
  const account = await fixture(page);
  await openBacklog(page, isMobile);
  const backlog = isMobile
    ? page.getByRole('region', { name: 'Backlog', exact: true })
    : page.getByRole('complementary', { name: 'Backlog', exact: true });
  await backlog.getByRole('button', { name: 'Planned', exact: true }).click();
  await page.getByRole('button', { name: 'New task in the backlog', exact: true }).click();
  if (isMobile) {
    await captureTitle(page).fill('New backlog task');
    await captureTitle(page).press('Enter');
  } else {
    const pane = page.getByRole('region', { name: 'Task', exact: true });
    const title = pane.getByRole('textbox', { name: 'Task title' });
    await title.fill('New backlog task');
    await title.press('Enter');
    await page.getByRole('button', { name: 'Back to the board', exact: true }).click();
  }
  await expect(backlog.getByRole('button', { name: 'All', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const card = backlog.getByRole('article', { name: /New backlog task$/ });
  await expect(card).toBeVisible();
  // The status is the create's own. The typed title follows in a later write, which the outbox
  // sends only once the create has streamed back, and a fresh load holds that stream while it
  // reads the device (THR-214), so find the row by the card's id rather than its title.
  const taskId = await card.getAttribute('data-card-id');
  await expect
    .poll(
      async () =>
        (await shapeRows(page.request, 'tasks', account.headers)).find((task) => task.id === taskId)
          ?.status_id,
    )
    .toBe(account.status('Ideas'));
});

test('drawer pulls start on filter pills and short lists without activating a filter or card', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(!isMobile && browserName !== 'firefox', 'Phone drawer; Firefox checks pointer pulls.');
  if (!isMobile) await page.setViewportSize({ width: 412, height: 915 });
  await fixture(page);
  const backlog = page.getByRole('region', { name: 'Backlog', exact: true });
  await openBacklog(page, true);
  await atDetent(backlog, 'half');
  const ideas = backlog.getByRole('button', { name: 'Ideas', exact: true });
  await pullFrom(page, isMobile, ideas, -340);
  await atDetent(backlog, 'full');
  await expect(ideas).toHaveAttribute('aria-pressed', 'false');
  await ideas.click();
  await expect(ideas).toHaveAttribute('aria-pressed', 'true');
  await pullFrom(page, isMobile, backlog.getByRole('region', { name: 'Backlog tasks' }), 500);
  await expect(backlog).not.toHaveAttribute('data-detent', 'full');
  await expect(page.getByRole('dialog', { name: 'Task', exact: true })).toHaveCount(0);
  // Return to half height, and preserve it when a closed-page pull dismisses that page.
  const handle = backlog.getByRole('button', { name: /^Backlog \d+$/ });
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  if ((await backlog.getAttribute('data-detent')) === 'full')
    await page.keyboard.press('ArrowDown');
  await atDetent(backlog, 'half');
  await openClosed(page, true);
  const closed = page.getByRole('dialog', { name: 'Closed', exact: true });
  await atHalfPage(closed);
  const done = closed.getByRole('button', { name: 'Done', exact: true });
  await pullFrom(page, isMobile, done, 220);
  await expect(closed).toHaveCount(0);
  await atDetent(backlog, 'half');
  await openClosed(page, true);
  await atHalfPage(closed);
  await expect(done).toHaveAttribute('aria-pressed', 'false');
  await done.click();
  await expect(done).toHaveAttribute('aria-pressed', 'true');
  await pullFrom(page, isMobile, closed.getByRole('region', { name: 'Closed tasks' }), 220);
  await expect(closed).toHaveCount(0);
  await atDetent(backlog, 'half');
});

test('drawer pulls require the scroll boundary at gesture start, including after fast scrolling', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(
    !isMobile && browserName !== 'firefox',
    'Phone scrolling; Firefox checks edge arbitration with a pointer.',
  );
  await page.setViewportSize({ width: 412, height: 730 });
  const account = await fixture(page);
  const { positionsBetween } = await import('../packages/shared/src/position');
  const positions = positionsBetween(null, null, 12);
  for (const status of ['Ideas', 'Done']) {
    for (let index = 0; index < 12; index++)
      await account.add(`${status} scroll ${index}`, status, 3, positions[index]!);
  }
  await openBacklog(page, true);
  const backlog = page.getByRole('region', { name: 'Backlog', exact: true });
  const list = backlog.getByRole('region', { name: 'Backlog tasks' });
  await expect(list.getByRole('article')).toHaveCount(14);
  await atDetent(backlog, 'half');
  const scroller = list.locator('[data-slot="scroll-area-viewport"]');
  // An upward pull from the top scrolls the list, leaving the half-open drawer alone.
  await pullFrom(page, isMobile, scroller, -100);
  await atDetent(backlog, 'half');
  if (isMobile)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await scrollListTo(scroller, { fromBottom: 30 });
  // Firefox has no native touch scrolling; advance it after pointerdown to check
  // the same boundary change. Android reaches the edge through the touch itself.
  await pullFrom(
    page,
    isMobile,
    scroller,
    -200,
    isMobile
      ? undefined
      : async () => {
          await scroller.evaluate((element) => element.scrollTo(0, element.scrollHeight));
        },
  );
  await atDetent(backlog, 'half');
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThan(2);
  // A new swipe starting at the bottom can raise the drawer.
  await pullFrom(page, isMobile, scroller, -330);
  await atDetent(backlog, 'full');
  // There is content above: pulling down scrolls instead of collapsing the drawer.
  await scrollListTo(scroller, { top: 240 });
  await pullFrom(page, isMobile, scroller, 100);
  await atDetent(backlog, 'full');
  if (isMobile)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(240);
  await scrollListTo(scroller, { top: 30 });
  await pullFrom(
    page,
    isMobile,
    scroller,
    340,
    isMobile
      ? undefined
      : async () => {
          await scroller.evaluate((element) => element.scrollTo(0, 0));
        },
  );
  await atDetent(backlog, 'full');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(2);
  // Reaching the top does not take over the scroll; lift and swipe again to pull.
  await pullFrom(page, isMobile, scroller, 340);
  await expect(backlog).not.toHaveAttribute('data-detent', 'full');
  await openClosed(page, true);
  const closed = page.getByRole('dialog', { name: 'Closed', exact: true });
  await atHalfPage(closed);
  // Opened at half height, its header pulls it up to the full history.
  await pullFrom(
    page,
    isMobile,
    closed.getByRole('heading', { name: 'Closed', exact: true }),
    // Ends inside the window, where a mouse still reports it.
    -250,
  );
  await expect(closed).toHaveAttribute('data-page-height', 'full');
  await expect.poll(async () => (await closed.boundingBox())!.y).toBeLessThan(10);
  await expect(closed.getByRole('article')).toHaveCount(14);
  // The list scrolls in its scroll area's viewport, as the backlog does.
  const history = closed.locator('[data-slot="scroll-area-viewport"]');
  await expect(history.getByRole('region', { name: 'Closed tasks', exact: true })).toBeVisible();
  await scrollListTo(history, { top: 240 });
  await pullFrom(page, isMobile, history, 100);
  await expect(closed).toBeVisible();
  await expect.poll(async () => (await closed.boundingBox())!.y).toBeLessThan(10);
  if (isMobile)
    await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBeLessThan(240);
  // The pull above flings the list toward the top; a fling left running would reach it
  // before the next gesture starts, which may then close the page.
  await scrollListTo(history, { top: 30 });
  await pullFrom(
    page,
    isMobile,
    history,
    220,
    isMobile
      ? undefined
      : async () => {
          await history.evaluate((element) => element.scrollTo(0, 0));
        },
  );
  await expect(closed).toBeVisible();
  await expect.poll(async () => (await closed.boundingBox())!.y).toBeLessThan(10);
  await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBeLessThan(2);
  // At the boundary the pull takes: back to half height, or closed if flung far enough.
  await pullFrom(page, isMobile, history, 220);
  await expect
    .poll(
      async () =>
        (await closed.count()) === 0 || (await closed.getAttribute('data-page-height')) === 'half',
    )
    .toBe(true);
  if (await closed.count()) {
    await pullFrom(
      page,
      isMobile,
      closed.getByRole('heading', { name: 'Closed', exact: true }),
      220,
    );
    await expect(closed).toHaveCount(0);
  }
});

test('synced primary tags show their quiet name and root color on cards', async ({ page }) => {
  const account = await fixture(page);
  const card = page.getByRole('article', { name: /Board parent$/ });
  await expect(card).not.toHaveAttribute('data-color');
  const root = await newTag(page.request, account, account.projectId, {
    name: 'Area',
    color: 'teal',
  });
  const child = await newTag(page.request, account, account.projectId, {
    name: 'Sync',
    parentId: root.id,
  });
  await tagTaskUpdate(page.request, account, account.ids['Board parent']!, {
    primaryTagId: { before: null, after: child.id },
  });
  await expect(card.getByText('Sync', { exact: true })).toBeVisible();
  await expect(card).toHaveAttribute('data-color', 'teal');
  const response = await page.request.patch(`/api/tags/${root.id}`, {
    headers: account.headers,
    data: { color: 'amber' },
  });
  expect(response.status()).toBe(200);
  await expect(card).toHaveAttribute('data-color', 'amber');
  await tagTaskUpdate(page.request, account, account.ids['Board parent']!, {
    primaryTagId: { before: child.id, after: null },
  });
  await expect(card).not.toHaveAttribute('data-color');
  await expect(card.getByText('Sync', { exact: true })).toHaveCount(0);
});

test('a task opened from the phone backlog shrinks back into its card as the drawer rises', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(
    !isMobile && browserName !== 'firefox',
    'Phone backlog; Firefox exercises the same phone viewport.',
  );
  if (!isMobile) await page.setViewportSize({ width: 412, height: 915 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { ids } = await fixture(page);
  const id = ids['Idea for later']!;
  const backlog = page.getByRole('region', { name: 'Backlog', exact: true });
  await backlog.getByRole('button', { name: /^Backlog \d+$/ }).click();
  await expect(backlog).toHaveAttribute('data-detent', 'half');
  const card = backlog.locator(`[data-card-id="${id}"]`);
  const pane = page.getByLabel('Task', { exact: true });
  // Back, then Escape: every way of closing the task runs the same transform.
  for (const close of [
    () => pane.getByRole('button', { name: 'Back to the board', exact: true }).click(),
    () => page.keyboard.press('Escape'),
  ]) {
    await expect(card).toBeVisible();
    await card.click();
    await expect(pane.getByRole('textbox', { name: 'Task title' })).toBeVisible();
    await expect(pane.locator('.bn-editor[contenteditable="true"]')).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    // Sampled every frame from Back until the card has been shown again for a few frames.
    const sampling = page.evaluate(async (id) => {
      type Box = { x: number; y: number; width: number; height: number };
      const box = (element: Element): Box => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      const frames: Array<{
        surface: Box | null;
        card: Box;
        shown: boolean;
        closing: boolean;
        onTop: boolean;
        edge: number;
      }> = [];
      const start = performance.now();
      await new Promise<void>((resolve) => {
        const step = () => {
          const screen = document.querySelector('[data-task-screen]');
          const surface = document.querySelector('[data-task-surface]');
          const landing = document.querySelector(`[data-drawer] [data-card-id="${id}"]`)!;
          const drawer = landing.closest('[data-drawer]')!;
          // Hit testing skips the closing screen, which is inert, so its stacking is compared.
          const z = (element: Element | null) =>
            element ? Number(getComputedStyle(element).zIndex) : 0;
          frames.push({
            surface: surface && box(surface),
            card: box(landing),
            shown: getComputedStyle(landing).visibility === 'visible',
            closing: screen?.getAttribute('aria-label') === 'Closing task',
            onTop: z(screen) > z(drawer),
            edge: Number(
              getComputedStyle(document.querySelector('[data-task-edge]') ?? document.body).opacity,
            ),
          });
          const closed = frames.findIndex((frame) => !frame.surface);
          if (frames.length > 1 && closed >= 0 && frames.length > closed + 2) return resolve();
          if (performance.now() - start > 5000) return resolve();
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
      return frames;
    }, id);
    await close();
    const frames = await sampling;
    const closing = frames.filter((frame) => frame.closing && frame.surface);
    const shown = frames.findIndex((frame) => !frame.surface);
    expect(closing.length).toBeGreaterThan(5);
    expect(shown).toBeGreaterThan(0);
    // It shrinks, staying over the drawer that carries its card, rather than dropping beneath it.
    expect(closing.every((frame) => frame.onTop)).toBe(true);
    expect(
      closing.some(
        ({ surface, card }) => surface!.height < 915 * 0.5 && surface!.height > card.height + 8,
      ),
    ).toBe(true);
    // It ends on the card's place in the risen drawer...
    const last = closing.at(-1)!;
    for (const key of ['x', 'y', 'width', 'height'] as const)
      expect(Math.abs(last.surface![key] - last.card[key])).toBeLessThan(4);
    expect(last.card.y).toBeLessThan(915 * 0.8);
    // ...wearing the card's edge, so it stands out from the drawer's glass before the card shows.
    expect(last.edge).toBeGreaterThan(0.9);
    // ...and the card is there as it goes, never an empty slot.
    expect(frames.slice(shown).every((frame) => frame.shown)).toBe(true);
    await expect(backlog).toHaveAttribute('data-detent', 'half');
  }
});
