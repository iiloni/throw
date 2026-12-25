import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

type Headers = Record<string, string>;

async function seed(request: APIRequestContext, headers: Headers) {
  const [ws] = await shapeRows(request, 'workspaces', headers);
  const workspaceId = String(ws?.id);
  const make = async (key: string, name: string, position: string) => {
    const statuses = [
      { id: randomUUID(), name: 'Backlog', category: 'backlog', isDefault: true, position: 'a0' },
      { id: randomUUID(), name: 'Working', category: 'active', isDefault: true, position: 'a1' },
      { id: randomUUID(), name: 'Done', category: 'done', isDefault: true, position: 'a2' },
      { id: randomUUID(), name: 'Dropped', category: 'cancelled', isDefault: true, position: 'a3' },
    ];
    const project = { id: randomUUID(), workspaceId, name, key, color: 'teal', icon: null };
    const response = await request.post('/api/projects', {
      headers,
      data: { ...project, position, statuses },
    });
    expect(response.status()).toBe(201);
    const status = (label: string) => statuses.find((row) => row.name === label)!.id;
    return { ...project, status };
  };
  const app = await make('APP', 'App', 'a0');
  const ops = await make('OPS', 'Operations', 'a1');
  let position = 0;
  const task = async (projectId: string, title: string, statusId: string) => {
    const id = randomUUID();
    const response = await request.post('/api/tasks', {
      headers,
      data: {
        id,
        projectId,
        title,
        statusId,
        priority: 3,
        position: `a${position++}`,
        parentId: null,
        description: null,
        descriptionVersion: null,
      },
    });
    expect(response.status()).toBe(201);
    return id;
  };
  const design = await task(app.id, 'Design the schema', app.status('Working'));
  const api = await task(app.id, 'Build the API', app.status('Backlog'));
  const ship = await task(app.id, 'Ship the release', app.status('Working'));
  const spike = await task(app.id, 'Research spike', app.status('Done'));
  await task(app.id, 'Tidy the docs', app.status('Working'));
  const keys = await task(ops.id, 'Rotate keys', ops.status('Working'));
  const hardware = await task(ops.id, 'Order hardware', ops.status('Working'));
  const blocks = async (sourceTaskId: string, targetTaskId: string) => {
    const response = await request.post('/api/task-relations', {
      headers,
      data: { id: randomUUID(), sourceTaskId, targetTaskId, kind: 'blocks' },
    });
    expect(response.status()).toBe(201);
  };
  await blocks(design, api);
  await blocks(api, ship);
  await blocks(spike, ship);
  await blocks(keys, ship);
  // Off the project board on both ends: drawn upstream of OPS-1, which it blocks.
  await blocks(hardware, keys);
  return { workspaceId, app, ops, design, api, ship, spike, keys };
}

const node = (page: Page, name: RegExp) =>
  page.locator('[data-graph-canvas]').getByRole('button', { name });

test('the dependency graph draws blocking work, opens tasks in place and keeps its view in the URL', async ({
  page,
  isMobile,
}) => {
  const { headers } = await signUp(page);
  const { workspaceId, app, design, ship } = await seed(page.request, headers);
  await page.goto(`/w/${workspaceId}/p/${app.id}?view=graph`);

  const designNode = node(page, /^APP-1 Design the schema/);
  const apiNode = node(page, /^APP-2 Build the API/);
  const shipNode = node(page, /^APP-3 Ship the release/);
  const keysNode = node(page, /^OPS-1 Rotate keys/);
  const hardwareNode = node(page, /^OPS-2 Order hardware/);
  await expect(designNode).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(designNode).toHaveAttribute('data-state', 'ready');
  await expect(apiNode).toHaveAttribute('data-state', 'blocked');
  await expect(shipNode).toHaveAttribute('data-state', 'blocked');
  // Another project's blocker stands at the end of its edge, with what blocks it in turn;
  // closed and unlinked work waits behind its toggles.
  await expect(keysNode).toHaveAttribute('data-state', 'blocked');
  await expect(hardwareNode).toHaveAttribute('data-state', 'ready');
  await expect(node(page, /Research spike/)).toHaveCount(0);
  await expect(node(page, /Tidy the docs/)).toHaveCount(0);
  await expect(page.locator('[data-graph-edge]')).toHaveCount(4);
  // Blockers stand to the left of what they block.
  const x = async (locator: ReturnType<typeof node>) => (await locator.boundingBox())!.x;
  await expect.poll(async () => (await x(apiNode)) > (await x(designNode))).toBe(true);
  await expect.poll(async () => (await x(shipNode)) > (await x(apiNode))).toBe(true);
  await page.screenshot({ path: test.info().outputPath('graph.png') });

  // Closed work comes in with its toggle, its edge drawn as settled.
  if (isMobile) {
    await page.getByRole('button', { name: 'Graph', exact: true }).click();
    await page.getByRole('switch', { name: 'Closed' }).click();
    await page.keyboard.press('Escape');
  } else {
    await page
      .getByRole('toolbar', { name: 'Graph display' })
      .getByRole('button', { name: 'Closed' })
      .click();
  }
  await expect(node(page, /Research spike/)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('[data-graph-edge]')).toHaveCount(5);
  await page.emulateMedia({ colorScheme: 'dark' });
  // Settled: the nodes spring to their new places and the theme fades over.
  await page.waitForTimeout(1200);
  await page.screenshot({ path: test.info().outputPath('graph-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });

  // Hovering a task (or focusing it) lights its chain and fades the rest.
  if (!isMobile) {
    await apiNode.hover();
    await expect(apiNode).toHaveAttribute('data-emphasis', 'focus');
    await expect(designNode).toHaveAttribute('data-emphasis', 'chain');
    await expect(shipNode).toHaveAttribute('data-emphasis', 'chain');
    await expect(keysNode).toHaveAttribute('data-emphasis', 'dimmed');
    await page.mouse.move(5, 5);
  }

  // A node opens its task as a card does, and the URL keeps both the view and the task.
  await shipNode.click();
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane).toBeVisible();
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Ship the release');
  await expect(page).toHaveURL(new RegExp(`view=graph.*task=${ship}|task=${ship}.*view=graph`));
  await page.reload();
  await expect(page.getByLabel('Task', { exact: true })).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(
    page.getByLabel('Task', { exact: true }).getByRole('textbox', { name: 'Task title' }),
  ).toHaveValue('Ship the release');
  await page.getByRole('button', { name: 'Back to the board' }).click();
  await expect(page.getByLabel('Task', { exact: true })).toHaveCount(0);
  await expect(designNode).toBeVisible();

  // Back to the board, which keeps the choice in the URL.
  const toggle = page.getByRole('button', { name: 'Dependency graph' });
  if (isMobile) await page.getByRole('button', { name: 'Show the board' }).click();
  else {
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await toggle.click();
  }
  await expect(page).toHaveURL(/view=board/);
  await expect(
    page.getByRole('article', { name: 'APP-1 Design the schema', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-graph-canvas]')).toHaveCount(0);

  if (!isMobile) {
    // The rail's toggle opens the graph again, and the graph goes with the board across projects.
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(page).toHaveURL(/view=graph/);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(designNode).toBeVisible();
    await designNode.focus();
    await page.keyboard.press('ArrowRight');
    await expect(apiNode).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/task=/);
    await expect(
      page.getByLabel('Task', { exact: true }).getByRole('textbox', { name: 'Task title' }),
    ).toHaveValue('Build the API');
    expect(design).toBeTruthy();
  }
});

test('the workspace board has a graph across its projects', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The project graph covers the phone; this checks the cross-project data');
  const { headers } = await signUp(page);
  const { workspaceId } = await seed(page.request, headers);
  await page.goto(`/w/${workspaceId}/board?view=graph`);
  const keysNode = node(page, /^OPS-1 Rotate keys/);
  await expect(keysNode).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // On the workspace board every project is on the board, so none of its tasks is external.
  await expect(keysNode).not.toHaveClass(/border-dashed/);
  await expect(page.locator('[data-graph-edge]')).toHaveCount(4);
  await page
    .getByRole('toolbar', { name: 'Graph display' })
    .getByRole('button', { name: 'Critical path' })
    .click();
  await expect(node(page, /^APP-1 Design the schema/)).toHaveAttribute('data-critical', '');
  await expect(node(page, /^APP-3 Ship the release/)).toHaveAttribute('data-critical', '');
  await expect(keysNode).not.toHaveAttribute('data-critical');
});

test('an empty graph says how to fill it, and its search narrows the graph', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Desktop search bar; the phone shares the same data path');
  const { headers } = await signUp(page);
  const { workspaceId, app } = await seed(page.request, headers);
  await page.goto(`/w/${workspaceId}/p/${app.id}?view=graph`);
  await expect(node(page, /^APP-1 Design the schema/)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.locator('[data-board-search-input]').fill('Tidy');
  await expect(page.getByRole('heading', { name: 'Nothing here matches' })).toBeVisible();
  await page.getByRole('button', { name: /Show 1 unlinked task/ }).click();
  await expect(node(page, /Tidy the docs/)).toBeVisible();
});

test('switching between the board and its graph cross-fades and settles the new view in', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(isMobile, 'The phone switches through the same shell view; this checks the motion');
  test.skip(
    browserName === 'firefox' &&
      !(await page.evaluate(() => CSS.supports('selector(:active-view-transition-type(a))'))),
    'This Firefox has no view transition types, so it runs no page transitions',
  );
  // For each switch: which view the transition captured as the page it leaves, and how the
  // arriving view's first card or node shows as the cross-fade starts.
  await page.addInitScript(() => {
    type Switch = { types: string[]; leftGraph: boolean; arriving: number };
    const log: Switch[] = [];
    Object.assign(window, { viewSwitches: log });
    const start = document.startViewTransition?.bind(document);
    if (!start) return;
    const opacity = (element: Element | null) => {
      let value = 1;
      for (let at = element; at; at = at.parentElement)
        value *= Number(getComputedStyle(at).opacity);
      return element ? value : -1;
    };
    document.startViewTransition = ((
      update?: ViewTransitionUpdateCallback | StartViewTransitionOptions,
    ) => {
      const types = update && typeof update === 'object' && update.types ? [...update.types] : [];
      const entry: Switch = {
        types,
        leftGraph: Boolean(document.querySelector('[data-graph-canvas]')),
        arriving: -1,
      };
      log.push(entry);
      const transition = start(update);
      transition.ready.then(
        () => {
          entry.arriving = opacity(
            document.querySelector('[data-graph-node]') ?? document.querySelector('[data-card-id]'),
          );
        },
        () => {},
      );
      return transition;
    }) as typeof document.startViewTransition;
  });
  const { headers } = await signUp(page);
  const { workspaceId, app } = await seed(page.request, headers);
  await page.goto(`/w/${workspaceId}/p/${app.id}?view=board`);
  const designCard = page.getByRole('article', { name: 'APP-1 Design the schema', exact: true });
  await expect(designCard).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  type Switch = { types: string[]; leftGraph: boolean; arriving: number };
  const switches = () =>
    page.evaluate(() => (window as unknown as { viewSwitches: Switch[] }).viewSwitches);
  const toggle = page.getByRole('button', { name: 'Dependency graph' });
  async function flip() {
    const count = (await switches()).length;
    await toggle.click();
    await expect.poll(async () => (await switches())[count]?.arriving ?? -1).toBeGreaterThan(-1);
    return (await switches())[count]!;
  }

  // The transition captures the board before the graph replaces it, and the graph settles in.
  const toGraph = await flip();
  expect(toGraph).toMatchObject({ types: ['fade'], leftGraph: false });
  expect(toGraph.arriving).toBeLessThan(0.5);
  const designNode = node(page, /^APP-1 Design the schema/);
  await expect(designNode).toBeVisible();
  await expect(designNode).toHaveCSS('opacity', '1');

  // Back again: the graph is what fades out, and the board's cards settle in as on a switch.
  const toBoard = await flip();
  expect(toBoard).toMatchObject({ types: ['fade'], leftGraph: true });
  expect(toBoard.arriving).toBeLessThan(0.5);
  await expect(designCard).toBeVisible();

  // A graph seen before still settles in rather than snapping into place.
  const again = await flip();
  expect(again.leftGraph).toBe(false);
  expect(again.arriving).toBeLessThan(0.5);
});

test('a double tap on the empty graph zooms in about its point, and back out to the fit', async ({
  page,
  isMobile,
}) => {
  const { headers } = await signUp(page);
  const { workspaceId, app } = await seed(page.request, headers);
  await page.goto(`/w/${workspaceId}/p/${app.id}?view=graph`);
  const designNode = node(page, /^APP-1 Design the schema/);
  await expect(designNode).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const canvas = page.locator('[data-graph-canvas]');
  type Point = { x: number; y: number };

  const view = () =>
    canvas.evaluate((element) => {
      const drawing = element.querySelector(':scope > [role="group"]')!;
      const { a, e, f } = new DOMMatrix(getComputedStyle(drawing).transform);
      return { scale: a, x: e, y: f };
    });
  async function settled() {
    let last = await view();
    await expect(async () => {
      const before = last;
      await page.waitForTimeout(150);
      last = await view();
      expect(last).toEqual(before);
    }).toPass();
    return last;
  }
  /** A point of the canvas with nothing on it for `room` pixels around. */
  const emptyPoint = (room: number) =>
    canvas.evaluate((element, room) => {
      const box = element.getBoundingClientRect();
      const empty = (x: number, y: number) => {
        const hit = document.elementFromPoint(x, y);
        return (
          hit !== null &&
          element.contains(hit) &&
          !hit.closest('[data-graph-node], [data-graph-overlay]')
        );
      };
      for (let y = box.top + room; y < box.bottom - room; y += 8)
        for (let x = box.left + room; x < box.right - room; x += 8)
          if ([-room, 0, room].every((dx) => [-room, 0, room].every((dy) => empty(x + dx, y + dy))))
            return { x, y };
      throw new Error('No empty point on the canvas');
    }, room);

  const session = isMobile ? await page.context().newCDPSession(page) : null;
  /**
   * Taps each point in turn, 100 ms apart by the events' own clock, so that a busy host cannot
   * stretch a double tap into two taps. The last touch moves by `drag` before it lifts.
   */
  async function touch(points: Point[], drag = 0) {
    let timestamp = Date.now() / 1000;
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Point[]) => {
      timestamp += 0.05;
      return session!.send('Input.dispatchTouchEvent', { type, touchPoints, timestamp });
    };
    for (const [index, point] of points.entries()) {
      await send('touchStart', [point]);
      if (drag && index === points.length - 1)
        for (const part of [0.5, 1])
          await send('touchMove', [{ x: point.x, y: point.y + drag * part }]);
      await send('touchEnd', []);
    }
  }
  const doubleTap = (point: Point) =>
    session ? touch([point, point]) : page.mouse.dblclick(point.x, point.y);

  const fit = await settled();
  const box = (await canvas.boundingBox())!;
  const point = await emptyPoint(8);
  const under = (at: { scale: number; x: number; y: number }) => ({
    x: (point.x - box.x - at.x) / at.scale,
    y: (point.y - box.y - at.y) / at.scale,
  });
  const close = Math.min(2, Math.max(1, fit.scale * 2));

  await doubleTap(point);
  await expect.poll(async () => (await view()).scale).toBeCloseTo(close, 3);
  const zoomed = await settled();
  expect(under(zoomed).x).toBeCloseTo(under(fit).x, 0);
  expect(under(zoomed).y).toBeCloseTo(under(fit).y, 0);
  expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1);
  expect(await page.evaluate(() => String(getSelection()))).toBe('');

  await doubleTap(await emptyPoint(8));
  await expect.poll(async () => (await view()).scale).toBeCloseTo(fit.scale, 3);
  const back = await settled();
  expect(back.x).toBeCloseTo(fit.x, 0);
  expect(back.y).toBeCloseTo(fit.y, 0);

  if (session) {
    // Two quick taps far apart are two taps.
    await touch([point, { x: point.x + 60, y: point.y }]);
    expect(await settled()).toEqual(back);
    // Holding the second tap and sliding down zooms in about its point, and sliding up out again.
    await touch([point, point], 60);
    const slidIn = await settled();
    expect(slidIn.scale / fit.scale).toBeCloseTo(Math.exp(60 * 0.008), 2);
    expect(under(slidIn).x).toBeCloseTo(under(back).x, 0);
    expect(under(slidIn).y).toBeCloseTo(under(back).y, 0);
    await touch([point, point], -60);
    expect((await settled()).scale).toBeCloseTo(fit.scale, 3);
    // One finger alone still pans.
    await touch([point], 60);
    const dragged = await settled();
    expect(dragged.scale).toBeCloseTo(fit.scale, 3);
    expect(dragged.y).toBeGreaterThan(back.y + 20);
    // Two fingers spreading zoom in, and lifting them right after is not a double tap.
    const fingers = (apart: number) =>
      [-1, 1].map((side, id) => ({
        x: box.x + box.width / 2 + side * apart,
        y: box.y + box.height / 2,
        id,
      }));
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: fingers(40),
    });
    for (const apart of [50, 60])
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: fingers(apart),
      });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const pinched = await settled();
    expect(pinched.scale / dragged.scale).toBeCloseTo(1.5, 1);
  } else {
    // A mouse that clicks and then drags pans.
    await page.mouse.click(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x, point.y + 60, { steps: 4 });
    await page.mouse.up();
    const dragged = await settled();
    expect(dragged.scale).toBeCloseTo(fit.scale, 5);
    expect(dragged.y).toBeCloseTo(back.y + 60, 0);
  }

  // Reduced motion gets there without a spring.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(designNode).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const still = await settled();
  const scales = canvas.evaluate(
    (element) =>
      new Promise<number[]>((resolve) => {
        const drawing = element.querySelector<HTMLElement>(':scope > [role="group"]')!;
        // The inline style: the app gives reduced motion a 0.01 ms transition, which the computed
        // one would still be at the start of.
        const seen = new Set<number>();
        new MutationObserver(() => seen.add(new DOMMatrix(drawing.style.transform).a)).observe(
          drawing,
          { attributeFilter: ['style'] },
        );
        setTimeout(() => resolve([...seen]), 1500);
      }),
  );
  await doubleTap(await emptyPoint(8));
  const seen = await scales;
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBeCloseTo(Math.min(2, Math.max(1, still.scale * 2)), 3);

  // A single tap on a card still opens its task.
  await page.reload();
  await expect(designNode).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await settled();
  if (isMobile) await designNode.tap();
  else await designNode.click();
  await expect(page.getByLabel('Task', { exact: true })).toBeVisible();
});

test.describe('a task expanded over the graph', () => {
  test.skip(({ isMobile }) => isMobile, 'A phone’s task already has the whole screen');

  const pane = (page: Page) => page.getByLabel('Task', { exact: true });
  const under = (page: Page) => page.locator('[data-board-under-pane]');
  const canvas = (page: Page) => page.locator('[data-graph-canvas]');
  const expandButton = (page: Page) => pane(page).getByRole('button', { name: 'Expand task' });
  const collapseButton = (page: Page) => pane(page).getByRole('button', { name: 'Show the board' });
  // By attribute: a covered node has no role to find it by.
  const nodeOf = (page: Page, id: string) => page.locator(`[data-graph-node="${id}"]`);

  /** The graph's pan and zoom, with the canvas they are drawn in. */
  async function viewOf(page: Page) {
    return canvas(page).evaluate((element) => ({
      transform: getComputedStyle(element.querySelector(':scope > [role="group"]')!).transform,
      width: element.getBoundingClientRect().width,
      height: element.getBoundingClientRect().height,
    }));
  }

  /** The view once it holds still for a few frames. */
  async function settledView(page: Page) {
    let last = await viewOf(page);
    await expect(async () => {
      const before = last;
      await page.waitForTimeout(150);
      last = await viewOf(page);
      expect(last).toEqual(before);
    }).toPass();
    return last;
  }

  async function expectCovered(page: Page) {
    await expect(collapseButton(page)).toBeVisible();
    await expect(under(page)).toHaveAttribute('inert', '');
    await expect(under(page)).toHaveAttribute('aria-hidden', 'true');
    await expect(under(page)).toHaveCSS('visibility', 'hidden');
    await expect(canvas(page)).toHaveCount(1);
    await expect(canvas(page)).toHaveCSS('visibility', 'hidden');
    await expect(page.getByRole('toolbar', { name: 'Graph display' })).toHaveCount(0);
  }

  async function expectUncovered(page: Page) {
    await expect(under(page)).not.toHaveAttribute('inert');
    await expect(under(page)).not.toHaveAttribute('aria-hidden');
    await expect(under(page)).toHaveCSS('opacity', '1');
    await expect(under(page)).toHaveCSS('visibility', 'visible');
    await expect(page.getByRole('toolbar', { name: 'Graph display' })).toBeVisible();
  }

  test('covers the project graph and gives it back as it was', async ({
    page,
    browser,
  }, testInfo) => {
    testInfo.annotations.push({ type: 'browser version', description: browser.version() });
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { headers } = await signUp(page);
    const { workspaceId, app, design, api, ship, keys } = await seed(page.request, headers);
    await page.goto(`/w/${workspaceId}/p/${app.id}?view=graph`);
    await expect(nodeOf(page, api)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

    // Search docked beside the graph, and the graph moved away from its fit.
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.locator('[data-board-search-input]');
    await expect(search).toBeVisible();
    await nodeOf(page, api).click();
    await expect(pane(page)).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Zoom' })
      .getByRole('button', { name: 'Zoom out' })
      .click();
    await page.mouse.move(5, 5);
    await expect(nodeOf(page, api)).toHaveAttribute('data-emphasis', 'focus');
    const before = await settledView(page);
    await page.screenshot({ path: testInfo.outputPath('split.png') });

    // The graph fades as the pane grows, and is not drawn once it is wholly covered.
    const fading = under(page).evaluate(
      (element) =>
        new Promise<number[]>((resolve) => {
          const samples: number[] = [];
          const started = performance.now();
          const step = () => {
            const style = getComputedStyle(element);
            samples.push(Number(style.opacity));
            if (style.visibility === 'hidden' || performance.now() - started > 4000)
              return resolve(samples);
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );
    await expandButton(page).click();
    const faded = await fading;
    expect(faded.filter((value) => value > 0.05 && value < 0.95).length).toBeGreaterThan(3);
    await expectCovered(page);
    await expect(search).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('expanded.png') });

    // Nothing of it is reached: not by a wheel or a drag over where it stands, nor by its keys.
    const box = (await canvas(page).boundingBox())!;
    await page.mouse.move(box.x + 12, box.y + box.height - 12);
    await page.mouse.wheel(0, 240);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + box.height - 90, { steps: 4 });
    await page.mouse.up();
    for (const key of ['+', '-', '0', 'ArrowRight', 'Home']) await page.keyboard.press(key);
    expect(await viewOf(page)).toEqual(before);
    for (let index = 0; index < 12; index++) {
      await page.keyboard.press('Tab');
      expect(
        await page.evaluate(
          () => document.activeElement?.closest('[data-board-under-pane]') === null,
        ),
      ).toBe(true);
    }

    // Collapsing finds the graph as it was.
    await collapseButton(page).click();
    await expectUncovered(page);
    await expect(search).toBeVisible();
    await page.mouse.move(5, 5);
    expect(await settledView(page)).toEqual(before);
    await expect(nodeOf(page, api)).toHaveAttribute('data-emphasis', 'focus');
    await expect(nodeOf(page, design)).toHaveAttribute('data-emphasis', 'chain');
    await expect(nodeOf(page, keys)).toHaveAttribute('data-emphasis', 'dimmed');

    // Closing an expanded task uncovers the graph; the next node opens expanded over it. Its
    // shortcut collapses it while the node still has the focus that opened it.
    await expandButton(page).click();
    await expectCovered(page);
    // Off the button, whose hint would take Escape first.
    await page.mouse.move(5, 5);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await page.locator('body').press('Escape');
    await expect(pane(page)).toHaveCount(0);
    await expectUncovered(page);
    await nodeOf(page, ship).click();
    await expectCovered(page);
    await page.mouse.move(5, 5);
    await page.locator('body').press('f');
    await expectUncovered(page);
    await expect(nodeOf(page, ship)).toHaveAttribute('data-emphasis', 'focus');
  });

  test('covers the workspace graph and its floating search with reduced motion', async ({
    page,
    browser,
  }, testInfo) => {
    testInfo.annotations.push({ type: 'browser version', description: browser.version() });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { headers } = await signUp(page);
    const { workspaceId, keys, ship } = await seed(page.request, headers);
    await page.goto(`/w/${workspaceId}/board?view=graph`);
    await expect(nodeOf(page, keys)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.locator('[data-board-search-float]');
    await expect(search).toBeVisible();
    await nodeOf(page, keys).click();
    await expect(pane(page)).toBeVisible();
    await page.mouse.move(5, 5);
    const before = await settledView(page);
    await page.screenshot({ path: testInfo.outputPath('split.png') });

    await expandButton(page).click();
    await expectCovered(page);
    await expect(search).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('expanded.png') });

    await collapseButton(page).click();
    await expectUncovered(page);
    await expect(search).toBeVisible();
    await page.mouse.move(5, 5);
    expect(await settledView(page)).toEqual(before);
    await expect(nodeOf(page, keys)).toHaveAttribute('data-emphasis', 'focus');
    await expect(nodeOf(page, ship)).toHaveAttribute('data-emphasis', 'chain');
  });
});
