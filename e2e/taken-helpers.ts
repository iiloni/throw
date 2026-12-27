import { expect, type Page, type Route } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';
import { endOpenRequests, serverConnection } from './server-connection';

// For tests of changes the server has taken but whose rows have not reached the device (ADR 0002).

export const text = (value: string) => [
  { type: 'paragraph', content: [{ type: 'text', text: value }] },
];

/** The text of a body as the server or the device holds it. */
export function plain(body: unknown) {
  const blocks = (typeof body === 'string' ? JSON.parse(body) : body) as {
    content: { text: string }[];
  }[];
  return blocks.map(({ content }) => content.map(({ text }) => text).join('')).join('\n');
}

/** A `serverConnection` that can also hold back the streams. */
export async function serverSwitch(page: Page) {
  const held: Route[] = [];
  let isStalled = false;
  const server = await serverConnection(page);
  await page.route('**/api/shapes/**', (route) => {
    if (!isStalled) return route.fallback();
    held.push(route);
  });
  const shapeOf = (route: Route) => new URL(route.request().url()).pathname.split('/').at(-1);
  return {
    /** Holds back the streams, and waits until these have asked again. */
    async stall(...shapes: string[]) {
      isStalled = true;
      // A stream asks once at a time. One that has asked already could still bring rows, and in a
      // production build it would only ask again after 20 seconds.
      await endOpenRequests(page);
      await expect
        .poll(() => shapes.every((shape) => held.some((route) => shapeOf(route) === shape)), {
          timeout: APP_LOAD_TIMEOUT,
        })
        .toBe(true);
    },
    async down() {
      isStalled = false;
      await server.down();
      held.length = 0;
    },
    up: ({ online = true } = {}) => server.up({ online }),
  };
}

export const pending = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
    return getSyncStatus().pending as number;
  });

/** What the device keeps of the changes the server has taken. */
const takenRecords = (page: Page) =>
  page.evaluate(async () => {
    const { createOutboxStorage } = await import(/* @vite-ignore */ '/src/lib/localStore.ts');
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const taken: { value: string }[] = await createOutboxStorage(getSignedInUser().id).taken.all();
    return taken.map(({ value }) => value);
  });

/**
 * Waits until the device keeps the change with this text as taken, which takes it out of the outbox
 * in the same step. Closing the page before that has the next one send it again. An earlier change
 * with the same text must be gone by then (`waitForNoneTaken`).
 */
export const waitForTaken = (page: Page, text: string) =>
  expect
    .poll(async () => (await takenRecords(page)).some((value) => value.includes(text)), {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe(true);

/** Waits until the rows of all that the server has taken are saved on the device. */
export const waitForNoneTaken = (page: Page) =>
  expect.poll(() => takenRecords(page), { timeout: 60_000 }).toEqual([]);

/** Adds a word to a comment as the device shows it, as its editor would. */
export const addWord = (page: Page, id: string, word: string) =>
  page.evaluate(
    async ({ id, word }) => {
      const { commentsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      const { editComment } = await import(/* @vite-ignore */ '/src/lib/comments.ts');
      const body = structuredClone(commentsCollection.get(id).body);
      body[0].content[0].text += ` ${word}`;
      editComment(id, body);
    },
    { id, word },
  );

export const shownComment = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { commentsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return commentsCollection.get(id)?.body ?? null;
  }, id);

export const storedRow = (
  page: Page,
  collection: 'comments' | 'projects' | 'statuses' | 'tasks',
  id: string,
) =>
  page.evaluate(
    async ({ collection, id }) => {
      const { commentsCollection, projectsCollection, statusesCollection, tasksCollection } =
        await import(/* @vite-ignore */ '/src/lib/collections.ts');
      const collections = {
        comments: commentsCollection,
        projects: projectsCollection,
        statuses: statusesCollection,
        tasks: tasksCollection,
      };
      const { adapter } = collections[collection].config.persistence;
      const rows: { key: string; value: Record<string, unknown> }[] =
        await adapter.scanRows(collection);
      return rows.find((row) => row.key === id)?.value ?? null;
    },
    { collection, id },
  );

/** Adds a word to a task's description as the device shows it, as its editor would. */
export const addToDescription = (page: Page, id: string, word: string) =>
  page.evaluate(
    async ({ id, word }) => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      const { saveDescription } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      const { description, descriptionVersion } = tasksCollection.get(id);
      const text = [description?.[0].content[0].text, word].filter(Boolean).join(' ');
      saveDescription(
        id,
        [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        descriptionVersion,
      );
    },
    { id, word },
  );
