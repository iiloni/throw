import { randomUUID } from 'node:crypto';
import { card, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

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
