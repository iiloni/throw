import { expect, type Page, type Route } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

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

/** Stands between the page and the server. Install it before the page's streams matter. */
export async function serverSwitch(page: Page) {
  let state: 'up' | 'stalled' | 'down' = 'up';
  const held: Route[] = [];
  const shapeOf = (route: Route) => new URL(route.request().url()).pathname.split('/').at(-1);
  await page.route('**/api/**', async (route) => {
    if (state === 'down') return route.abort('connectionrefused');
    if (state === 'stalled' && route.request().url().includes('/api/shapes/')) {
      held.push(route);
      return;
    }
    return route.fallback();
  });
  return {
    /** Holds back the streams. A stream asks once at a time, so a held one has nothing under way. */
    async stall(...shapes: string[]) {
      state = 'stalled';
      await expect
        .poll(() => shapes.every((shape) => held.some((route) => shapeOf(route) === shape)), {
          timeout: APP_LOAD_TIMEOUT,
        })
        .toBe(true);
    },
    async down() {
      state = 'down';
      await Promise.all(
        held.splice(0).map((route) => route.abort('connectionrefused').catch(() => {})),
      );
    },
    async up() {
      state = 'up';
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    },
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
