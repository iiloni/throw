import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';
import { APP_LOAD_TIMEOUT, shapeRows, signUpUnopened } from './helpers';

/**
 * A fresh account with a project whose board has a known set of tasks: two backlog statuses,
 * two active columns, done and cancelled.
 */
export async function fixture(page: Page, empty = false) {
  const account = await signUpUnopened(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const projectId = randomUUID();
  const workspaceId = String(workspace?.id);
  const statusSeeds = [
    ['Ideas', 'backlog', 'a0', true],
    ['Planned', 'backlog', 'a1', false],
    ['Build', 'active', 'a0', true],
    ['Review', 'active', 'a1', false],
    ['Done', 'done', 'a0', true],
    ['Cancelled', 'cancelled', 'a0', true],
  ] as const;
  const statuses = statusSeeds.map(([name, category, position, isDefault]) => ({
    id: randomUUID(),
    name,
    category,
    position,
    isDefault,
  }));
  const status = (name: string) => statuses.find((item) => item.name === name)!.id;
  const response = await page.request.post('/api/projects', {
    headers: account.headers,
    data: {
      id: projectId,
      workspaceId,
      name: 'Real board',
      key: 'BRD',
      color: 'teal',
      icon: 'target',
      position: 'a0',
      statuses,
    },
  });
  expect(response.status()).toBe(201);
  const ids: Record<string, string> = {};
  async function add(
    title: string,
    name: string,
    priority = 3,
    position = 'a0',
    parentId: string | null = null,
  ) {
    const id = randomUUID();
    const response = await page.request.post('/api/tasks', {
      headers: account.headers,
      data: {
        id,
        projectId,
        title,
        statusId: status(name),
        priority,
        position,
        parentId,
        description: null,
        descriptionVersion: null,
      },
    });
    expect(response.status()).toBe(201);
    ids[title] = id;
    return id;
  }
  if (!empty) {
    const parent = await add('Board parent', 'Build', 1);
    await add('Subtask in progress', 'Build', 3, 'a0', parent);
    await add('Subtask complete', 'Done', 3, 'a1', parent);
    await add('Low priority', 'Build', 5);
    await add('Earlier position', 'Build', 3, 'a0');
    await add('Later position', 'Build', 3, 'a1');
    await add('Review this', 'Review', 2);
    await add('Idea for later', 'Ideas', 4);
    await add('Planned first', 'Planned', 2);
    await add('Finished', 'Done');
    await add('Cancelled work', 'Cancelled');
  }
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=board`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Real board', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();
  if (!empty) await expect(page.getByRole('article', { name: /Board parent$/ })).toBeVisible();
  return { ...account, projectId, workspaceId, ids, status, add };
}

export const cardIds = (page: Page, region: string) =>
  page
    .getByRole('region', { name: region, exact: true })
    .getByRole('article')
    .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-card-id')));

/**
 * A fresh account whose workspace has two projects for the cross-project board: Kitchen (teal)
 * and Garden (orange). They share Ideas, Done and Cancelled, which the board mirrors as lanes, and
 * Kitchen's active statuses (Doing and Tasting) differ from Garden's (Doing), so together they
 * show one Active column. `statusIds` names each status by its project: `Kitchen/Done`.
 */
export async function workspaceFixture(page: Page) {
  const account = await signUpUnopened(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace?.id);
  const ids: Record<string, string> = {};
  const statusIds: Record<string, string> = {};
  const projectIds: Record<string, string> = {};
  const seeds = [
    {
      name: 'Kitchen',
      key: 'KIT',
      color: 'teal',
      position: 'a0',
      statuses: [
        ['Ideas', 'backlog', 'a0', true],
        ['Doing', 'active', 'a0', true],
        ['Tasting', 'active', 'a1', false],
        ['Done', 'done', 'a0', true],
        ['Cancelled', 'cancelled', 'a0', true],
      ],
      tasks: [
        ['Sharpen knives', 'Ideas', 3],
        ['Bake bread', 'Doing', 1],
        ['Simmer stock', 'Doing', 3],
        ['Taste the soup', 'Tasting', 3],
        ['Wash up', 'Done', 3],
        ['Flambé', 'Cancelled', 3],
      ],
    },
    {
      name: 'Garden',
      key: 'GDN',
      color: 'orange',
      position: 'a1',
      statuses: [
        ['Ideas', 'backlog', 'a0', true],
        ['Doing', 'active', 'a0', true],
        ['Done', 'done', 'a0', true],
        ['Cancelled', 'cancelled', 'a0', true],
      ],
      tasks: [
        ['Plan the beds', 'Ideas', 2],
        ['Water tomatoes', 'Doing', 1],
        ['Prune roses', 'Doing', 4],
        ['Pick apples', 'Done', 3],
      ],
    },
  ] as const;
  for (const seed of seeds) {
    const projectId = randomUUID();
    projectIds[seed.name] = projectId;
    const statuses = seed.statuses.map(([name, category, position, isDefault]) => {
      const id = randomUUID();
      statusIds[`${seed.name}/${name}`] = id;
      return { id, name, category, position, isDefault };
    });
    const created = await page.request.post('/api/projects', {
      headers: account.headers,
      data: {
        id: projectId,
        workspaceId,
        name: seed.name,
        key: seed.key,
        color: seed.color,
        icon: null,
        position: seed.position,
        statuses,
      },
    });
    expect(created.status()).toBe(201);
    for (const [title, status, priority] of seed.tasks) {
      const id = randomUUID();
      const response = await page.request.post('/api/tasks', {
        headers: account.headers,
        data: {
          id,
          projectId,
          title,
          statusId: statusIds[`${seed.name}/${status}`],
          priority,
          position: 'a0',
          parentId: null,
          description: null,
          descriptionVersion: null,
        },
      });
      expect(response.status()).toBe(201);
      ids[title] = id;
    }
  }
  await page.goto(`/w/${workspaceId}/board`);
  await expect(page.getByRole('region', { name: 'Active', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('article', { name: /Water tomatoes$/ })).toBeVisible();
  return { ...account, workspaceId, ids, statusIds, projectIds };
}

export type Point = { x: number; y: number };

export async function centre(target: Locator | Point): Promise<Point> {
  if (!('boundingBox' in target)) return target;
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Waits, in the page, until every rearranging place has sat unshifted and still, with no copy
 * in flight, for 300 ms of painted frames.
 */
export const boardAtRest = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const started = performance.now();
        let quiet = started;
        let last = '';
        const tick = (now: number) => {
          const places = [...document.querySelectorAll<HTMLElement>('[data-rearrange]')];
          const moving =
            document.querySelector('[data-rearrange-copy], [data-landing-copy]') !== null ||
            places.some(
              (element) =>
                element.style.translate || element.style.clipPath || element.style.zIndex,
            );
          const layout = places
            .map((element) => {
              const box = element.getBoundingClientRect();
              return `${element.dataset.rearrange}:${box.left.toFixed(1)},${box.top.toFixed(1)}`;
            })
            .join('|');
          if (moving || layout !== last) quiet = now;
          last = layout;
          if (now - quiet >= 300) resolve();
          else if (now - started > 15_000) reject(new Error('The board never came to rest'));
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );

/**
 * Carries a card with the mouse through `path`, pausing at each point so the board can
 * respond (a rail's dwell, a column folding), then drops it unless told to keep holding.
 */
export async function carry(
  page: Page,
  card: Locator,
  path: (Locator | Point)[],
  { pause = 120, drop = true }: { pause?: number; drop?: boolean } = {},
) {
  // Pressed only once the board and the card stand still. The board's first moments are its
  // busiest (entry, sync landing, the collections that start after it), and a press then could
  // miss the card or never lift it, leaving the rest of the carry to move an empty pointer.
  await boardAtRest(page);
  const start = await centre(await settled(card));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // Past the slop, so the press becomes a drag.
  await page.mouse.move(start.x + 4, start.y + 8, { steps: 4 });
  // Lifted: a carry that never took fails here, not later at whatever it was meant to open.
  await expect(page.locator('[data-overlay]').first()).toBeVisible();
  for (const point of path) {
    const { x, y } = await centre(point);
    await page.mouse.move(x, y, { steps: 14 });
    await page.waitForTimeout(pause);
  }
  if (drop) await page.mouse.up();
}

export async function taskRow(page: Page, headers: Record<string, string>, id: string) {
  return (await shapeRows(page.request, 'tasks', headers)).find((row) => row.id === id);
}

export const card = (page: Page, title: string) =>
  page.getByRole('article', { name: new RegExp(`${title}$`) });

export async function settled(target: Locator) {
  let last = '';
  for (;;) {
    const box = await target.boundingBox();
    const now = JSON.stringify(box);
    if (box && now === last) return target;
    last = now;
    await target.page().waitForTimeout(100);
  }
}

/**
 * A rail's or gallery's width once it has held still for 300 ms of painted frames. A gallery's
 * cards are laid out for its resting width at once and stand still while it springs open, so
 * they settle before it does; a row that changes under a rail still springing re-aims that
 * spring rather than being followed exactly.
 */
export const restingWidth = (target: Locator) =>
  target.evaluate(
    (element) =>
      new Promise<number>((resolve, reject) => {
        const started = performance.now();
        let still = started;
        let last = Number.NaN;
        const tick = (now: number) => {
          const width = element.getBoundingClientRect().width;
          if (width !== last) still = now;
          last = width;
          if (now - still >= 300) resolve(width);
          else if (now - started > 10_000) reject(new Error('The width never came to rest'));
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );

/**
 * A finger on the screen, through Chromium's touch input, so long presses are real touches.
 *
 * Each touch is stamped with when the finger did it. Dispatching one waits until the page has
 * handled it, and on a loaded runner that wait can run past a long press (`HOLD_MS`): an
 * unstamped touch would then say the finger held still for it, and a pull would never start. The
 * time spent waiting on the page is left out of the stamps; every other wait still counts.
 */
export async function finger(page: Page) {
  const session = await page.context().newCDPSession(page);
  let at: Point = { x: 0, y: 0 };
  const epoch = Date.now() - performance.now();
  let waited = 0;
  const send = async (type: string, point?: Point) => {
    const sent = performance.now();
    await session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: point ? [point] : [],
      timestamp: (epoch + sent - waited) / 1000,
    });
    waited += performance.now() - sent;
  };
  return {
    async press(target: Locator | Point, ms = 500) {
      at = await centre('boundingBox' in target ? await settled(target) : target);
      await send('touchStart', at);
      await page.waitForTimeout(ms);
    },
    async move(target: Locator | Point, ms = 400) {
      const to = await centre('boundingBox' in target ? await settled(target) : target);
      const from = at;
      const frames = Math.max(2, Math.round(ms / 16));
      for (let frame = 1; frame <= frames; frame++) {
        const t = frame / frames;
        await send('touchMove', {
          x: from.x + (to.x - from.x) * t,
          y: from.y + (to.y - from.y) * t,
        });
        await page.waitForTimeout(16);
      }
      at = to;
    },
    async hold(ms: number) {
      await page.waitForTimeout(ms);
    },
    async lift() {
      await send('touchEnd');
    },
    async tap(target: Locator | Point) {
      at = await centre('boundingBox' in target ? await settled(target) : target);
      await send('touchStart', at);
      await page.waitForTimeout(60);
      await send('touchEnd');
    },
  };
}

/** Gives the account a second workspace, whose one project has one task. */
export async function addWorkspace(page: Page, headers: Record<string, string>) {
  const other = { workspace: randomUUID(), project: randomUUID(), task: randomUUID() };
  const status = randomUUID();
  const post = async (path: string, data: object) =>
    expect((await page.request.post(path, { headers, data })).status()).toBe(201);
  await post('/api/workspaces', { id: other.workspace, name: 'Side job', position: 'a5' });
  await post('/api/projects', {
    id: other.project,
    workspaceId: other.workspace,
    name: 'Shed',
    key: 'SHD',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses: [
      { id: status, name: 'Doing', category: 'active', position: 'a0', isDefault: true },
      ...(['backlog', 'done', 'cancelled'] as const).map((category) => ({
        id: randomUUID(),
        name: category,
        category,
        position: 'a0',
        isDefault: true,
      })),
    ],
  });
  await post('/api/tasks', {
    id: other.task,
    projectId: other.project,
    title: 'Paint the shed',
    statusId: status,
    priority: 3,
    position: 'a0',
    parentId: null,
    description: null,
    descriptionVersion: null,
  });
  return other;
}
