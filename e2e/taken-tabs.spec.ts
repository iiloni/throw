import { workspaceFixture } from './board-helpers';
import { expect, type Page, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync } from './helpers';
import { cutOffServer } from './server-connection';
import { waitForTaken } from './taken-helpers';

// A change the server has taken, followed by two tabs that read the log at different speeds (ADR 0002).

type Message = {
  value?: { name?: string };
  headers: { control?: string; lsn?: string; op_position?: number };
};

/** Where a tab leaves when its comparison ended. */
type Comparing = { comparison: Promise<number> };

/**
 * Has a tab read the projects' log only up to where one gets a name, as if it had asked just before.
 * Its later requests are held.
 */
async function slowReader(page: Page) {
  let isHolding = false;
  let name: string | null = null;
  const held: Route[] = [];
  async function answer(route: Route) {
    if (name === null) return route.fallback();
    const response = await route.fetch();
    const messages: unknown = await response.json().catch(() => null);
    const end = Array.isArray(messages)
      ? messages.findIndex(({ value }: Message) => value?.name === name)
      : -1;
    if (end < 0) return route.fulfill({ response });
    const read = (messages as Message[]).slice(0, end);
    const last = read.at(-1);
    if (!last) throw new Error(`Nothing comes before ${name}.`);
    isHolding = true;
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        'electric-offset': `${last.headers.lsn}_${last.headers.op_position}`,
        'electric-up-to-date': '',
      },
      json: [...read, { headers: { control: 'up-to-date' } }],
    });
  }
  await page.route(/\/api\/shapes\/projects\?/, async (route) => {
    if (isHolding) held.push(route);
    else await answer(route);
  });
  /** Waits until the tab has read all it was given: only then does it ask for more. */
  const isWaiting = () =>
    expect.poll(() => held.length, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(0);
  return {
    isWaiting,
    hold: async () => {
      isHolding = true;
      await isWaiting();
    },
    readUntil: async (next: string) => {
      name = next;
      isHolding = false;
      await Promise.all(held.splice(0).map(answer));
    },
  };
}

const projectName = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { projectsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return (projectsCollection.get(id)?.name ?? null) as string | null;
  }, id);

/** How far the device has read the log without the change, as it keeps it. */
const keptOffset = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const [taken] = await createOutboxStorage(getSignedInUser().id).taken.all();
    return (taken ? JSON.parse(taken.value).sent[0].sentAt.offset : null) as string | null;
  });

/** The changes that the device keeps to be sent. */
const queuedChanges = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const outbox = createOutboxStorage(getSignedInUser().id);
    const keys: string[] = (await outbox.keys()).filter((key: string) => key.startsWith('tx:'));
    return (await Promise.all(keys.map((key) => outbox.get(key)))) as (string | null)[];
  });

test('a change shows after an offline restart though a slower tab read the log after a faster one', async ({
  page,
  context,
}) => {
  test.slow();
  const slow = await slowReader(page);
  const { headers, projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  await waitForDeviceSync(page);
  // Something for the request that is under way, which otherwise waits up to 20 seconds for it.
  const holding = slow.hold();
  const nudged = await page.request.patch(`/api/projects/${projectIds.Kitchen}`, {
    headers,
    data: { name: 'Nudge' },
  });
  expect(nudged.ok()).toBe(true);
  await holding;
  // Another device renames it twice, and then this one does.
  for (const name of ['First', 'Second']) {
    const renamed = await page.request.patch(`/api/projects/${id}`, { headers, data: { name } });
    expect(renamed.ok()).toBe(true);
  }
  await page.evaluate(async (id) => {
    const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
    updateProject(id, { name: 'Mine' });
  }, id);
  await waitForTaken(page, 'Mine');
  const before = await keptOffset(page);

  // A tab that opens now follows the change too, and has read both of the others.
  const second = await context.newPage();
  const fast = await slowReader(second);
  await fast.readUntil('Mine');
  await second.goto(page.url());
  await fast.isWaiting();
  await expect.poll(() => keptOffset(second), { timeout: APP_LOAD_TIMEOUT }).not.toBe(before);
  const further = await keptOffset(second);

  // The first tab only now reads the first of them.
  await slow.readUntil('Second');
  await slow.isWaiting();
  // Nothing says when it has kept its place, if it does.
  await page.waitForTimeout(1000);
  // Soft, so that a failure also says what the next page shows.
  expect.soft(await keptOffset(page)).toBe(further);

  await cutOffServer(context);
  const reopened = await context.newPage();
  await Promise.all([page.close(), second.close()]);
  await reopened.goto('/');
  await expect(async () => {
    expect(await projectName(reopened, id)).toBe('Mine');
  }).toPass({ timeout: APP_LOAD_TIMEOUT });
});

test('a change made while another tab compares its places is kept through a reload', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(
    isMobile,
    'What the device stores does not depend on the layout; the change above does.',
  );
  test.slow();
  const { projectIds } = await workspaceFixture(page);
  await waitForDeviceSync(page);
  // It has no outbox, as the first tab keeps that.
  const other = await context.newPage();
  await other.goto(page.url());
  await waitForDeviceSync(other);
  await cutOffServer(context);

  let hold = (_: Route) => {};
  const busy = new Promise<Route>((resolve) => {
    hold = resolve;
  });
  await other.route('**/busy', (route) => hold(route));

  // The other tab asks what is kept of a change, and is too busy to hear it until the test says so.
  // Not awaited before that: with a trace, Playwright ends a step only once it has a picture of its
  // page.
  const asked = other.evaluate(async () => {
    const { createOutboxStorage } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const outbox = createOutboxStorage(getSignedInUser().id);
    await outbox.replace(new Map([['taken:compared', 'made up']]));
    const { get } = IDBObjectStore.prototype;
    await new Promise<void>((resolve) => {
      IDBObjectStore.prototype.get = function (key) {
        if (key === 'taken:compared') {
          IDBObjectStore.prototype.get = get;
          setTimeout(() => {
            // Nothing else runs in the tab until this is answered.
            const request = new XMLHttpRequest();
            request.open('GET', '/busy', false);
            request.send();
          });
          resolve();
        }
        return get.call(this, key);
      };
      (window as unknown as Comparing).comparison = outbox.taken
        .revise('compared', (value: string) => value)
        .then(() => Date.now());
    });
  });
  const held = await busy;
  await page.evaluate(async (id) => {
    const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
    updateProject(id, { name: 'Mine' });
  }, projectIds.Garden!);
  await page.reload({ waitUntil: 'commit' });
  const left = await page.evaluate(() => performance.timeOrigin);
  await held.fulfill({ body: '' });
  await asked;
  // Not what the page shows: the other tab is in line for the outbox, and may have it by now. This
  // one would not show what waits there then.
  expect(await queuedChanges(page)).toContainEqual(expect.stringContaining('Mine'));
  // The other tab was still at it as the first one left the page. Otherwise this shows nothing.
  const compared = await other.evaluate(() => (window as unknown as Comparing).comparison);
  expect(compared).toBeGreaterThan(left);
});
