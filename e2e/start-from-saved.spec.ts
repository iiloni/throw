import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addWorkspace, card, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, createAccount } from './helpers';

// A page starts with the rows an earlier one saved, and asks the server only for what has changed since
// (ADR 0002). Here nothing of the app is open while it changes.

const TABLES = ['workspaces', 'projects', 'statuses', 'tasks'] as const;

/** The ids of the rows in the page and in the device's database, by table. */
const rows = (page: Page) =>
  page.evaluate(async (tables) => {
    const { workspacesCollection, projectsCollection, statusesCollection, tasksCollection } =
      await import(/* @vite-ignore */ '/src/lib/collections.ts');
    const collections = [
      workspacesCollection,
      projectsCollection,
      statusesCollection,
      tasksCollection,
    ];
    const found: Record<string, { shown: string[]; saved: string[] }> = {};
    for (const [index, table] of tables.entries()) {
      const collection = collections[index];
      const saved: Array<{ key: string }> =
        await collection.config.persistence.adapter.scanRows(table);
      found[table] = {
        shown: [...collection.keys()].map(String).sort(),
        saved: saved.map(({ key }) => String(key)).sort(),
      };
    }
    return found;
  }, TABLES);

/** Notes from where on the page asks for each table. The first answer to `-1` is the whole table. */
function askedFrom(page: Page) {
  const asked: Record<string, string[]> = {};
  page.on('request', (request) => {
    const url = new URL(request.url());
    const table = url.pathname.match(/^\/api\/shapes\/(.+)$/)?.[1];
    if (table) asked[table] = [...(asked[table] ?? []), url.searchParams.get('offset') ?? ''];
  });
  return asked;
}

async function setUp(page: Page) {
  const fixture = await workspaceFixture(page);
  const { headers } = fixture;
  const other = await addWorkspace(page, headers);
  await expect
    .poll(async () => (await rows(page)).tasks, { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ saved: expect.arrayContaining([other.task]) });
  const address = page.url();
  // Leaves the app, as closing it does.
  await page.goto('about:blank');
  return { ...fixture, other, address };
}

test('a start asks only for what has changed since the last', async ({ page }) => {
  const { headers, ids, other, address } = await setUp(page);
  const id = ids['Bake bread']!;
  const renamed = await page.request.patch(`/api/tasks/${id}`, {
    headers,
    data: {
      changeId: randomUUID(),
      changes: { title: { before: 'Bake bread', after: 'Bake rye' } },
    },
  });
  expect(renamed.status()).toBe(200);

  const asked = askedFrom(page);
  await page.goto(address);
  await expect(card(page, 'Bake rye')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  for (const table of TABLES)
    await expect.poll(() => asked[table]?.length, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(1);
  for (const table of TABLES) expect(asked[table], table).not.toContain('-1');
  const { tasks } = await rows(page);
  expect(tasks?.shown).toEqual([...Object.values(ids), other.task].sort());
});

test('what a removed workspace held is gone at the next start', async ({ page, isMobile }) => {
  test.skip(isMobile, 'What the device keeps does not depend on the layout.');
  const { headers, ids, other, workspaceId, address } = await setUp(page);
  const removed = await page.request.delete(`/api/workspaces/${other.workspace}`, { headers });
  expect(removed.status()).toBe(200);

  await page.goto(address);
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const tasks = Object.values(ids).sort();
  await expect
    .poll(() => rows(page), { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({
      workspaces: { shown: [workspaceId], saved: [workspaceId] },
      tasks: { shown: tasks, saved: tasks },
    });
  const { projects, statuses } = await rows(page);
  for (const { shown, saved } of [projects!, statuses!]) expect(saved).toEqual(shown);
  expect(projects?.shown).not.toContain(other.project);
});

/**
 * Runs SQL on this checkout's database: nothing in the app adds or removes a member yet. Postgres can
 * hold back the last commit on a quiet server, so another follows, as `db/walNudge.ts` does.
 */
const sql = (statement: string) =>
  execFileSync(
    './scripts/dev.sh',
    [
      ...['psql', '-v', 'ON_ERROR_STOP=1', '-c', statement],
      ...['-c', "SELECT pg_logical_emit_message(true, 'throw_nudge', '')"],
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

/** Takes the page to the background or brings it back, as Electric's client is told of it. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

test.describe('the rows of a workspace someone was removed from', () => {
  test.skip(({ isMobile }) => isMobile, 'What the device keeps does not depend on the layout.');
  test.slow();

  /** A device with the rows of the user's own workspace and of one that another user shares. */
  async function visited(page: Page) {
    const { ids, user } = await workspaceFixture(page);
    const tasks = Object.values(ids).sort();
    await expect
      .poll(async () => (await rows(page)).tasks, { timeout: APP_LOAD_TIMEOUT })
      .toEqual({ shown: tasks, saved: tasks });
    const own = await rows(page);
    const other = await addWorkspace(page, (await createAccount(page.request)).headers);
    sql(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('${other.workspace}', '${user.id}', 'member')`,
    );
    const added = { workspaces: 1, projects: 1, statuses: 4, tasks: 1 };
    await expect
      .poll(
        async () => {
          const now = await rows(page);
          return TABLES.map((table) => now[table]!.saved.length - own[table]!.saved.length);
        },
        { timeout: APP_LOAD_TIMEOUT },
      )
      .toEqual(TABLES.map((table) => added[table]));
    await page.goto('about:blank');
    return {
      own,
      address: `/w/${other.workspace}/board`,
      remove: () =>
        sql(
          `DELETE FROM workspace_members WHERE workspace_id = '${other.workspace}' AND user_id = '${user.id}'`,
        ),
    };
  }

  /** Opens the shared workspace in a tab that has gone on from the device's rows. */
  async function open(page: Page, address: string) {
    const asked = askedFrom(page);
    await page.goto(address);
    await expect(card(page, 'Paint the shed')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    for (const table of TABLES)
      await expect
        .poll(() => asked[table]?.length, { timeout: APP_LOAD_TIMEOUT })
        .toBeGreaterThan(1);
    for (const table of TABLES) expect(asked[table], table).not.toContain('-1');
  }

  type Rows = Awaited<ReturnType<typeof rows>>;
  async function expectGone(page: Page, own: Rows) {
    await expect.poll(() => rows(page), { timeout: APP_LOAD_TIMEOUT }).toEqual(own);
    await expect(card(page, 'Paint the shed')).toHaveCount(0);
  }

  test('go from an open tab', async ({ page }) => {
    const { own, address, remove } = await visited(page);
    await open(page, address);
    remove();
    await expectGone(page, own);
  });

  test('go at the next start, which leaves the device with rows to go on from', async ({
    page,
  }) => {
    const { own, address, remove } = await visited(page);
    remove();
    await page.goto(address);
    await expectGone(page, own);
    await page.goto('about:blank');
    const asked = askedFrom(page);
    await page.goto(address);
    for (const table of TABLES)
      await expect
        .poll(() => asked[table]?.length, { timeout: APP_LOAD_TIMEOUT })
        .toBeGreaterThan(1);
    await expectGone(page, own);
    for (const table of TABLES) expect(asked[table], table).not.toContain('-1');
  });

  test('go from a tab that is hidden just as it hears of that', async ({ page }) => {
    const { own, address, remove } = await visited(page);
    // Electric calls off its requests then, also the one whose answer is in and not yet used.
    await page.addInitScript(() => {
      const read = Response.prototype.text;
      Response.prototype.text = async function () {
        const body = await read.call(this);
        if (this.url.includes('/api/shapes/tasks') && /"event":\s*"move-out"/.test(body)) {
          Response.prototype.text = read;
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new Event('visibilitychange'));
        }
        return body;
      };
    });
    await open(page, address);
    remove();
    await page.waitForFunction(() => document.hidden, undefined, { timeout: APP_LOAD_TIMEOUT });
    // Time for the tab to use the answer, if it does.
    await page.waitForTimeout(500);
    await setHidden(page, false);
    await expectGone(page, own);
  });

  test('go from a hidden tab too, after another tab has saved that they are gone', async ({
    page,
    context,
  }) => {
    const { own, address, remove } = await visited(page);
    await open(page, address);
    const tab = await context.newPage();
    await open(tab, address);
    await setHidden(page, true);
    remove();
    await expectGone(tab, own);
    expect((await rows(page)).tasks?.shown).not.toEqual(own.tasks?.shown);
    await setHidden(page, false);
    await expectGone(page, own);
    await expectGone(tab, own);
  });
});
