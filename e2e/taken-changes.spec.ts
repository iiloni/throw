import { fixture, taskRow, workspaceFixture } from './board-helpers';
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
  waitForTaken,
} from './taken-helpers';

// Changes the server has taken but whose rows have not reached the device (ADR 0002).

test('editing a comment after an offline restart keeps what the server had taken', async ({
  page,
}) => {
  test.slow();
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
  const onServer = async () => {
    const row = (await shapeRows(page.request, 'comments', headers)).find((each) => each.id === id);
    return plain(row?.body);
  };

  await server.stall('comments');
  await addWord(page, id, 'BBB');
  await expect.poll(onServer).toBe('AAA BBB');
  await waitForTaken(page, 'AAA BBB');
  await server.down();
  await page.reload();
  // Carries on through a second reload, such as one that recovers a dropped load (`fixtures.ts`).
  await expect(async () => {
    expect(await shownComment(page, id)).not.toBeNull();
  }).toPass({ timeout: APP_LOAD_TIMEOUT });
  await addWord(page, id, 'CCC');
  await server.up();

  await expect.poll(() => pending(page), { timeout: 60_000 }).toBe(0);
  await expect.poll(onServer).toBe('AAA BBB CCC');
  await expect.poll(async () => plain(await shownComment(page, id))).toBe('AAA BBB CCC');
});

test('a task made before the first sync is there after an offline restart', async ({ page }) => {
  test.slow();
  // No task has streamed when the server takes it, nor does one afterwards.
  const isTasks = (url: URL) => url.pathname === '/api/shapes/tasks';
  await page.route(isTasks, (route) => route.abort());
  const { projectId, headers } = await fixture(page, true);
  const id = await page.evaluate(async (projectId) => {
    const { createTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    return createTask(projectId, { title: 'Made at once' }) as string;
  }, projectId);
  await waitForTaken(page, 'Made at once');
  const title = () =>
    page.evaluate(async (id) => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      return (tasksCollection.get(id)?.title ?? null) as string | null;
    }, id);
  const isShown = () =>
    expect(async () => expect(await title()).toBe('Made at once')).toPass({
      timeout: APP_LOAD_TIMEOUT,
    });

  const isApi = (url: URL) => url.pathname.startsWith('/api/');
  await page.route(isApi, (route) => route.abort());
  await page.reload();
  await isShown();
  // It is still there on the page after that, and gives way to the server's row in the end.
  await page.reload();
  await isShown();
  await page.unroute(isApi);
  await page.unroute(isTasks);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitForNoneTaken(page);
  expect(await title()).toBe('Made at once');
  expect((await taskRow(page, headers, id))?.title).toBe('Made at once');
});

/** Edits a field, loses the stream, reopens the app offline and edits it again. */
async function editAcrossRestart(
  page: Page,
  shape: 'tasks' | 'projects',
  id: string,
  addWord: (word: string) => Promise<unknown>,
  onServer: () => Promise<string | undefined>,
) {
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  await addWord('AAA');
  await expect.poll(onServer, { timeout: APP_LOAD_TIMEOUT }).toMatch(/AAA$/);
  await expect
    .poll(async () => JSON.stringify(await storedRow(page, shape, id)), {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toContain('AAA');

  await server.stall(shape);
  await addWord('BBB');
  await expect.poll(onServer).toMatch(/AAA BBB$/);
  await waitForTaken(page, 'AAA BBB');
  await server.down();
  await page.reload();
  await expect(async () => {
    const shown = await page.evaluate(
      async ({ shape, id }) => {
        const { projectsCollection, tasksCollection } = await import(
          /* @vite-ignore */ '/src/lib/collections.ts'
        );
        return (shape === 'tasks' ? tasksCollection : projectsCollection).has(id) as boolean;
      },
      { shape, id },
    );
    expect(shown).toBe(true);
  }).toPass({ timeout: APP_LOAD_TIMEOUT });
  await addWord('CCC');
  await server.up();
  await expect.poll(() => pending(page), { timeout: 60_000 }).toBe(0);
}

test('a task’s title edited after an offline restart keeps what the server had taken', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  const onServer = async () => String((await taskRow(page, headers, id))?.title);
  const addToTitle = (word: string) =>
    page.evaluate(
      async ({ id, word }) => {
        const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
        const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
        updateTask(id, { title: `${tasksCollection.get(id).title} ${word}` });
      },
      { id, word },
    );
  await editAcrossRestart(page, 'tasks', id, addToTitle, onServer);
  await expect.poll(onServer).toBe('Bake bread AAA BBB CCC');
});

test('a description edited after an offline restart keeps what the server had taken', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  const onServer = async () => {
    const description = (await taskRow(page, headers, id))?.description;
    return description ? plain(description) : undefined;
  };
  await editAcrossRestart(page, 'tasks', id, (word) => addToDescription(page, id, word), onServer);
  await expect.poll(onServer).toBe('AAA BBB CCC');
});

test('project instructions edited after an offline restart keep what the server had taken', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { headers, projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  const onServer = async () => {
    const row = (await shapeRows(page.request, 'projects', headers)).find((each) => each.id === id);
    return row?.instructions ? String(row.instructions) : undefined;
  };
  const addToInstructions = (word: string) =>
    page.evaluate(
      async ({ id, word }) => {
        const { projectsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
        const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
        const { instructions } = projectsCollection.get(id);
        updateProject(id, { instructions: [instructions, word].filter(Boolean).join(' ') });
      },
      { id, word },
    );
  await editAcrossRestart(page, 'projects', id, addToInstructions, onServer);
  await expect.poll(onServer).toBe('AAA BBB CCC');
});

const renameProject = (page: Page, id: string, name: string) =>
  page.evaluate(
    async ({ id, name }) => {
      const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
      updateProject(id, { name });
    },
    { id, name },
  );

const projectName = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { projectsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return (projectsCollection.get(id)?.name ?? null) as string | null;
  }, id);

/** The changes to a project that any tab sends from here on. */
function watchChanges(page: Page, id: string) {
  const sent: string[] = [];
  page.context().on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().endsWith(`/api/projects/${id}`))
      sent.push(request.postData() ?? '');
  });
  return sent;
}

test('a change the server took is not sent again over a newer one after a restart', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { headers, projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  await waitForDeviceSync(page);
  await context.route('**/api/shapes/**', (route) => route.abort());
  await renameProject(page, id, 'Yard');
  await waitForTaken(page, 'Yard');
  const reopened = await context.newPage();
  await page.close();

  // Another device renames it after that.
  const renamed = await reopened.request.patch(`/api/projects/${id}`, {
    headers,
    data: { name: 'Orchard' },
  });
  expect(renamed.ok()).toBe(true);
  const sent = watchChanges(reopened, id);
  await context.unroute('**/api/shapes/**');
  await reopened.goto('/');
  await expect(async () => {
    expect(await projectName(reopened, id)).toBe('Orchard');
  }).toPass({ timeout: APP_LOAD_TIMEOUT });
  await reopened.waitForTimeout(2000);
  expect(sent).toEqual([]);
  expect(await projectName(reopened, id)).toBe('Orchard');
});

test('a change the server took is not sent again by the tab that takes the outbox over', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  await waitForDeviceSync(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await waitForDeviceSync(second);

  await page.route('**/api/shapes/**', (route) => route.abort());
  await renameProject(page, id, 'Yard');
  await waitForTaken(page, 'Yard');
  await expect.poll(() => projectName(second, id), { timeout: APP_LOAD_TIMEOUT }).toBe('Yard');
  await renameProject(second, id, 'Orchard');
  await expect.poll(() => pending(second), { timeout: APP_LOAD_TIMEOUT }).toBe(0);

  const sent = watchChanges(second, id);
  await page.close();
  await expect
    .poll(
      () =>
        second.evaluate(async () => {
          const { getSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
          return getSyncStatus().sharedTab as boolean;
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(false);
  await second.waitForTimeout(1000);
  expect(sent).toEqual([]);
  expect(await projectName(second, id)).toBe('Orchard');
});

/** Changes whose value the server can have already, each with that value and a newer one. */
const repeatable = [
  {
    what: 'a project’s name',
    shape: 'projects',
    field: 'name',
    same: 'Yard',
    newer: 'Orchard',
    change: renameProject,
  },
  {
    what: 'a status’s place',
    shape: 'statuses',
    field: 'position',
    same: 'aY',
    newer: 'aZ',
    change: (page: Page, id: string, position: string) =>
      page.evaluate(
        async ({ id, before }) => {
          const { moveStatus } = await import(/* @vite-ignore */ '/src/lib/statuses.ts');
          moveStatus(id, { position: before }, null);
        },
        { id, before: position === 'aY' ? 'aX' : 'aY' },
      ),
  },
] as const;

// The server answers these with a transaction that changed nothing. Throw relies on Electric to
// stream that one too (ADR 0002): a change is shown over newer rows while it waits for its own.
for (const { what, shape, field, same, newer, change } of repeatable)
  for (const from of ['this', 'another'])
    test(`${what} that the server had already does not show over a newer one from ${from} device`, async ({
      page,
      isMobile,
    }) => {
      test.skip(isMobile, 'The outbox does not depend on the layout.');
      test.slow();
      const { headers, projectIds, statusIds } = await workspaceFixture(page);
      const id = shape === 'projects' ? projectIds.Garden! : statusIds['Garden/Doing']!;
      const changeElsewhere = async (value: string) => {
        const data = { [field]: value };
        const changed = await page.request.patch(`/api/${shape}/${id}`, { headers, data });
        expect(changed.ok()).toBe(true);
      };
      /** The value on screen, and the one that streamed, which may show under another. */
      const values = () =>
        page.evaluate(
          async ({ shape, field, id }) => {
            const { projectsCollection, statusesCollection } = await import(
              /* @vite-ignore */ '/src/lib/collections.ts'
            );
            const collection = shape === 'projects' ? projectsCollection : statusesCollection;
            return {
              shown: collection.get(id)?.[field] as string | undefined,
              streamed: collection._state.syncedData.get(id)?.[field] as string | undefined,
            };
          },
          { shape, field, id },
        );
      const server = await serverSwitch(page);
      await waitForDeviceSync(page);
      await server.stall(shape);
      await changeElsewhere(same);
      await change(page, id, same);
      await waitForTaken(page, same);
      if (from === 'this') await change(page, id, newer);
      else await changeElsewhere(newer);
      await server.down();
      await server.up();
      await page.reload();

      // At once: a change whose transaction never streams is given up after half a minute.
      await expect(async () => {
        expect((await values()).streamed).toBe(newer);
        expect(await pending(page)).toBe(0);
      }).toPass({ timeout: APP_LOAD_TIMEOUT });
      expect((await values()).shown).toBe(newer);
      await expect
        .poll(async () => (await storedRow(page, shape, id))?.[field], {
          timeout: APP_LOAD_TIMEOUT,
        })
        .toBe(newer);
      await server.down();
      await page.reload();
      await expect(async () => {
        expect((await values()).shown).toBeDefined();
      }).toPass({ timeout: APP_LOAD_TIMEOUT });
      expect((await values()).shown).toBe(newer);
    });

test('a tag and a reminder the server has show after an offline restart, and count as sent', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { ids, projectIds } = await workspaceFixture(page);
  const taskId = ids['Bake bread']!;
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  const tagId = await page.evaluate(async (projectId) => {
    const { createTag } = await import(/* @vite-ignore */ '/src/lib/tags.ts');
    return createTag(projectId, { name: 'Oven' }) as string;
  }, projectIds.Kitchen!);
  await expect.poll(() => pending(page), { timeout: APP_LOAD_TIMEOUT }).toBe(0);
  // Until the device has saved where a stream is, it cannot tell what is newer than a change.
  await expect(async () => {
    const saved = await page.evaluate(async () => {
      const { remindersCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      const { adapter } = remindersCollection.config.persistence;
      return (await adapter.loadCollectionMetadata('reminders')).length as number;
    });
    expect(saved).toBeGreaterThan(0);
  }).toPass({ timeout: 60_000 });
  await waitForNoneTaken(page);

  await server.stall('task-tags', 'reminders');
  const startsAt = '2036-05-04T09:30';
  await page.evaluate(
    async ({ taskId, tagId, startsAt }) => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      const { setSecondaryTag } = await import(/* @vite-ignore */ '/src/lib/tags.ts');
      const { setReminder } = await import(/* @vite-ignore */ '/src/lib/reminders.ts');
      setSecondaryTag(taskId, tagId, true);
      const timeZone = 'Europe/Helsinki';
      setReminder(tasksCollection.get(taskId), { startsAt, timeZone, recurrence: null });
    },
    { taskId, tagId, startsAt },
  );
  await waitForTaken(page, tagId);
  // It is sent once the first has waited for its stream.
  await expect(() => waitForTaken(page, startsAt)).toPass({ timeout: 60_000 });
  await server.down();
  await page.reload();

  // At once: the phone's alarms are set from what the page has as it opens.
  await expect(async () => {
    const state = await page.evaluate(async (taskId) => {
      const { remindersCollection, taskTagsCollection } = await import(
        /* @vite-ignore */ '/src/lib/collections.ts'
      );
      const { unsyncedChanges } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
      const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
      const { startsAt, nextAt } = remindersCollection.get(taskId) ?? {};
      return {
        tagIds: [...taskTagsCollection.values()]
          .filter((row: { taskId: string }) => row.taskId === taskId)
          .map((row: { tagId: string }) => row.tagId),
        startsAt,
        nextAt,
        unsynced: await unsyncedChanges({ user: getSignedInUser() }),
      };
    }, taskId);
    expect(state).toEqual({ tagIds: [tagId], startsAt, nextAt: startsAt, unsynced: 0 });
  }).toPass({ timeout: APP_LOAD_TIMEOUT });
});

test('a write whose connection drops halfway is not sent again from its start', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { headers, ids, workspaceId } = await workspaceFixture(page);
  const trashed = [ids['Bake bread']!, ids['Simmer stock']!];
  await waitForDeviceSync(page);
  await page.evaluate(async (trashed) => {
    const { trashTasks } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    trashTasks(trashed);
  }, trashed);
  await expect.poll(() => pending(page), { timeout: APP_LOAD_TIMEOUT }).toBe(0);
  await waitForNoneTaken(page);

  // Emptying the trash sends a request for each task. Only the first gets through.
  const purged: string[] = [];
  let isDown = true;
  await context.route('**/api/tasks/*', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const id = new URL(route.request().url()).pathname.split('/').at(-1)!;
    const isFirst = purged.length === 0;
    if (isDown && !isFirst) return route.abort('connectionrefused');
    purged.push(id);
    return route.fallback();
  });
  await page.evaluate(async (workspaceId) => {
    const { emptyTrash } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    emptyTrash(workspaceId);
  }, workspaceId);
  await expect.poll(() => purged.length, { timeout: APP_LOAD_TIMEOUT }).toBe(1);
  await waitForTaken(page, purged[0]!);
  const reopened = await context.newPage();
  await page.close();

  isDown = false;
  await reopened.goto('/');
  await expect
    .poll(async () => (await taskRow(reopened, headers, trashed[1]!)) ?? null, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBeNull();
  await expect(async () => {
    const left = await reopened.evaluate(async (trashed) => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      return trashed.filter((id) => tasksCollection.has(id));
    }, trashed);
    expect(left).toEqual([]);
    expect(await pending(reopened)).toBe(0);
  }).toPass({ timeout: 60_000 });
  expect(purged.toSorted()).toEqual(trashed.toSorted());
});

test('the app opens offline though the database that holds a taken change never answers', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const { projectIds } = await workspaceFixture(page);
  const id = projectIds.Garden!;
  const server = await serverSwitch(page);
  await waitForDeviceSync(page);
  await server.stall('projects');
  await renameProject(page, id, 'Yard');
  await waitForTaken(page, 'Yard');
  await server.down();
  // It opens, and is then asked for rows.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: { type?: string }) {
      if (message.type !== 'execute') post.call(this, message);
    };
  });
  await page.reload();
  // The routes render once `collections.ts` has loaded, which the change holds up.
  await expect(page.getByRole('main')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // Nothing was given up: the next page still has the change to show.
  await waitForTaken(page, 'Yard');
});
