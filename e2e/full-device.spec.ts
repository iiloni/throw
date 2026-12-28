import { workspaceFixture } from './board-helpers';
import { type BrowserContext, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync } from './helpers';
import { pending } from './taken-helpers';

// A device whose storage is full or fails while the server takes its changes (ADR 0002).
// `lib/fullDevice.test.ts` has the cases that need no browser.

/** What the outbox's storage refuses in every tab, across reloads. */
type Refused = 'nothing' | 'removals' | 'everything';
const REFUSED = 'test-storage-refuses';

/** Has IndexedDB roll back what the outbox may not store or remove, as it does on a full device. */
const watchStorage = (context: BrowserContext) =>
  context.addInitScript((key) => {
    const refused = new WeakSet<IDBTransaction>();
    const { put, delete: remove } = IDBObjectStore.prototype;
    const { commit } = IDBTransaction.prototype;
    const note = (store: IDBObjectStore, removes: boolean) => {
      if (!store.transaction.db.name.startsWith('throw-outbox-')) return;
      const refuses = localStorage.getItem(key);
      if (refuses === 'everything' || (removes && refuses === 'removals'))
        refused.add(store.transaction);
    };
    IDBObjectStore.prototype.put = function (...args) {
      note(this, false);
      return put.apply(this, args);
    };
    IDBObjectStore.prototype.delete = function (...args) {
      note(this, true);
      return remove.apply(this, args);
    };
    IDBTransaction.prototype.commit = function () {
      if (refused.has(this)) this.abort();
      else commit.call(this);
    };
  }, REFUSED);
const refuse = (page: Page, what: Refused) =>
  page.evaluate(([key, what]) => localStorage.setItem(key, what), [REFUSED, what] as const);

const rename = (page: Page, id: string, name: string) =>
  page.evaluate(
    async ({ id, name }) => {
      const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
      updateProject(id, { name });
    },
    { id, name },
  );

const nameOf = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { projectsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return (projectsCollection.get(id)?.name ?? null) as string | null;
  }, id);
const expectName = (page: Page, id: string, name: string) =>
  expect.poll(() => nameOf(page, id), { timeout: APP_LOAD_TIMEOUT }).toBe(name);

/** How many changes the device has in its outbox, also those that are done. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const keys: string[] = await createOutboxStorage(getSignedInUser().id).keys();
    return keys.filter((key) => key.startsWith('tx:')).length;
  });

/** How many changes signing out would say it deletes. */
const unsent = (page: Page) =>
  page.evaluate(async () => {
    const { unsyncedChanges } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    return (await unsyncedChanges({ user: getSignedInUser() })) as number;
  });

/** A project that the server and the device have, and the names that this browser sends for it. */
async function open(page: Page, before: (name: string) => Promise<void> = async () => {}) {
  await watchStorage(page.context());
  const { headers, projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  await waitForDeviceSync(page);
  const names: string[] = [];
  await page.context().route(`**/api/projects/${id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const { name } = route.request().postDataJSON();
    await before(name);
    names.push(name);
    await route.continue();
  });
  /** Another device renames it. */
  const renameElsewhere = async (name: string) => {
    const renamed = await page.request.patch(`/api/projects/${id}`, { headers, data: { name } });
    expect(renamed.ok()).toBe(true);
  };
  return { id, names, renameElsewhere };
}

/** Opens another tab beside it, which does not have the outbox. */
async function openTab(page: Page, id: string, name: string) {
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expectName(tab, id, name);
  return tab;
}

test.beforeEach(() => test.slow());

test('a name that could not be removed at first does not come back over a newer one', async ({
  page,
}) => {
  // The device has room again just as the second name goes out.
  const { id, names } = await open(page, async (name) => {
    if (name === 'Second') await refuse(page, 'nothing');
  });
  await refuse(page, 'removals');
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await expect.poll(() => names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['First', 'Second']);
  // The page closes as soon as anything has left its outbox.
  await expect.poll(() => stored(page), { intervals: [50] }).toBeLessThan(2);
  await page.reload();
  await expectName(page, id, 'Second');
  await expect.poll(() => pending(page)).toBe(0);
  // A later change is sent after whatever the page found in its outbox.
  await rename(page, id, 'Third');
  await expect
    .poll(() => names, { timeout: APP_LOAD_TIMEOUT })
    .toEqual(['First', 'Second', 'Third']);
});

test('names that could not be removed are not unsent, and go again in order', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout.');
  const { id, names, renameElsewhere } = await open(page);
  const other = await openTab(page, id, 'Garden');
  await refuse(page, 'removals');
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await expect.poll(() => names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['First', 'Second']);
  await expect.poll(() => pending(page)).toBe(0);
  expect(await stored(page)).toBe(2);
  for (const tab of [page, other]) await expect.poll(() => unsent(tab)).toBe(0);

  // The next page cannot tell that they are done. It sends both, and the newer one stands.
  await page.reload();
  await expect
    .poll(() => names, { timeout: APP_LOAD_TIMEOUT })
    .toEqual(['First', 'Second', 'First', 'Second']);
  for (const tab of [page, other]) await expectName(tab, id, 'Second');

  // They leave by themselves once they can, and what another device does after that stays.
  await refuse(page, 'nothing');
  await expect.poll(() => stored(page), { timeout: 70_000 }).toBe(0);
  await renameElsewhere('Theirs');
  await page.reload();
  for (const tab of [page, other]) await expectName(tab, id, 'Theirs');
  await rename(page, id, 'Third');
  await expect.poll(() => names.slice(4), { timeout: APP_LOAD_TIMEOUT }).toEqual(['Third']);
});

test('a sign-out in another tab asks about no change that is done but still stored', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the device stores does not depend on the layout.');
  const { id, names } = await open(page);
  const other = await openTab(page, id, 'Garden');
  await refuse(page, 'removals');
  await rename(page, id, 'First');
  await expect.poll(() => names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['First']);
  await expect.poll(() => pending(page)).toBe(0);
  expect(await stored(page)).toBe(1);

  await other.goto('/settings/account');
  await other
    .getByRole('button', { name: 'Sign out', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  // Without a question before it.
  for (const tab of [other, page])
    await expect(tab).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
  await expect
    .poll(
      () =>
        other.evaluate(async () =>
          (await indexedDB.databases()).filter(({ name }) => name?.startsWith('throw-outbox-')),
        ),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toEqual([]);
  expect(names).toEqual(['First']);
});
