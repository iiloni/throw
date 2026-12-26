import { taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, waitForCommentsSync, waitForDeviceSync } from './helpers';
import {
  addToDescription,
  addWord,
  pending,
  plain,
  serverSwitch,
  shownComment,
  storedRow,
  text,
  waitForNoneTaken,
} from './taken-helpers';

// Changes that reached the server while its answer was lost. They are sent again, and the server
// says that it has them (ADR 0002).

const NOT_LAYOUT = 'What the device keeps does not depend on the layout.';

test.beforeEach(() => test.slow());

type Answer = { txid: number | null };

/** The server gets the first such request, and its answer is lost. Lists what it says to two. */
async function loseAnswer(page: Page, method: string, path: RegExp) {
  const answers: Answer[] = [];
  await page.route(path, async (route) => {
    if (route.request().method() !== method || answers.length > 1) return route.fallback();
    const response = await route.fetch();
    answers.push((await response.json()) as Answer);
    if (answers.length > 1) return route.fulfill({ response });
    await route.abort('connectionreset');
  });
  return answers;
}

/** Waits until the server has said for the second time that it has the change, and nothing is left. */
async function waitForReplay(page: Page, answers: Answer[]) {
  await expect.poll(() => answers.length, { timeout: APP_LOAD_TIMEOUT }).toBe(2);
  // The same change, not one that the server made again.
  expect(answers.map(({ txid }) => txid)).toEqual([expect.any(Number), null]);
  await expect.poll(() => queued(page), { timeout: APP_LOAD_TIMEOUT }).toBe(0);
}

/** How many writes the outbox still has to send. */
const queued = (page: Page) =>
  page.evaluate(async () => {
    const { queuedWriteIds } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    return ((await queuedWriteIds(getSignedInUser().id)) as string[]).length;
  });

const shownTask = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return (tasksCollection.get(id) ?? null) as Record<string, unknown> | null;
  }, id);
const shownDescription = async (page: Page, id: string) => {
  const task = await shownTask(page, id);
  return task?.description ? plain(task.description) : null;
};

/** Reads it once the page is up, also after a second reload that recovers a dropped load. */
const eventually = (read: () => Promise<unknown>, value: unknown) =>
  expect(async () => expect(await read()).toEqual(value)).toPass({ timeout: APP_LOAD_TIMEOUT });

test('a description whose answer was lost is there after an offline restart, and in the next edit', async ({
  page,
}) => {
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  const onServer = async () => {
    const description = (await taskRow(page, headers, id))?.description;
    return description ? plain(description) : null;
  };
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  await addToDescription(page, id, 'AAA');
  await expect
    .poll(async () => JSON.stringify(await storedRow(page, 'tasks', id)), {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toContain('AAA');
  await waitForNoneTaken(page);

  await server.stall('tasks');
  const answers = await loseAnswer(page, 'PATCH', /\/api\/tasks\/[^/]+$/);
  await addToDescription(page, id, 'BBB');
  await waitForReplay(page, answers);
  expect(await shownDescription(page, id)).toBe('AAA BBB');

  await server.down();
  await page.reload();
  await eventually(() => shownDescription(page, id), 'AAA BBB');
  await page.goto(`${new URL(page.url()).pathname}?task=${id}`);
  await eventually(() => shownDescription(page, id), 'AAA BBB');
  await addToDescription(page, id, 'CCC');
  await server.up();
  await expect.poll(() => pending(page), { timeout: 60_000 }).toBe(0);
  await expect.poll(onServer).toBe('AAA BBB CCC');
  await waitForNoneTaken(page);
  expect(await shownDescription(page, id)).toBe('AAA BBB CCC');
});

test('a comment whose answer was lost is there after an offline restart, and in the next edit', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  const { headers, ids } = await workspaceFixture(page);
  const server = await serverSwitch(page);
  await waitForCommentsSync(page);
  const id = await page.evaluate(
    async ({ taskId, body }) => {
      const { addComment } = await import(/* @vite-ignore */ '/src/lib/comments.ts');
      return addComment(taskId, body) as string;
    },
    { taskId: ids['Bake bread']!, body: text('AAA') },
  );
  await expect
    .poll(async () => (await storedRow(page, 'comments', id))?.createdAt ?? null, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .not.toBeNull();
  await waitForNoneTaken(page);
  const onServer = async () => {
    const row = (await shapeRows(page.request, 'comments', headers)).find((each) => each.id === id);
    return plain(row?.body);
  };
  const shown = async () => plain((await shownComment(page, id)) ?? []);

  await server.stall('comments');
  const answers = await loseAnswer(page, 'PATCH', /\/api\/comments\/[^/]+$/);
  await addWord(page, id, 'BBB');
  await waitForReplay(page, answers);

  await server.down();
  await page.reload();
  await eventually(shown, 'AAA BBB');
  await addWord(page, id, 'CCC');
  await server.up();
  await expect.poll(() => pending(page), { timeout: 60_000 }).toBe(0);
  await expect.poll(onServer).toBe('AAA BBB CCC');
  await waitForNoneTaken(page);
  expect(await shown()).toBe('AAA BBB CCC');
});

test('a new task whose answer was lost is there after an offline restart', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  const { headers, projectIds } = await workspaceFixture(page);
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  await server.stall('tasks');
  const answers = await loseAnswer(page, 'POST', /\/api\/tasks$/);
  const id = await page.evaluate(async (projectId) => {
    const { createTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    return createTask(projectId, { title: 'Just made' }) as string;
  }, projectIds.Kitchen!);
  await waitForReplay(page, answers);

  await server.down();
  await page.reload();
  const title = async () => (await shownTask(page, id))?.title;
  await eventually(title, 'Just made');
  await server.up();
  await waitForNoneTaken(page);
  expect(await title()).toBe('Just made');
  // Once, with the number the server gave it.
  const made = (await shapeRows(page.request, 'tasks', headers)).filter(
    (row) => row.title === 'Just made',
  );
  expect(made.map((row) => row.id)).toEqual([id]);
  expect((await shownTask(page, id))?.number).toBe(Number(made[0]?.number));
});

test('an edit whose answer was lost makes way for a newer one of another device', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, NOT_LAYOUT);
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  await waitForNoneTaken(page);
  await server.stall('tasks');
  const answers = await loseAnswer(page, 'PATCH', /\/api\/tasks\/[^/]+$/);
  await addToDescription(page, id, 'Mine');
  await waitForReplay(page, answers);
  const { descriptionVersion } = (await shownTask(page, id)) ?? {};
  const newer = await page.request.patch(`/api/tasks/${id}`, {
    headers,
    data: {
      changeId: crypto.randomUUID(),
      changes: {
        description: {
          before: descriptionVersion,
          after: { version: crypto.randomUUID(), document: text('Theirs') },
        },
      },
    },
  });
  expect(await newer.json()).toMatchObject({ txid: expect.any(Number), refused: [] });

  await server.down();
  await page.reload();
  await eventually(() => shownDescription(page, id), 'Mine');
  await server.up();
  await eventually(() => shownDescription(page, id), 'Theirs');
  await waitForNoneTaken(page);
  // Nothing puts it back, also not for a page that opens later.
  await server.down();
  await page.reload();
  await eventually(() => shownDescription(page, id), 'Theirs');
});
