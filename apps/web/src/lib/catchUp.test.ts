import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createCatchUp,
  GIVE_UP_MS,
  LINGER_MS,
  MIN_SHOWN_MS,
  SHOW_AFTER_MS,
  SILENCE_MS,
} from './catchUp';
import { updateSyncStatus } from './syncStatus';

let hidden = false;
let catchUp: ReturnType<typeof createCatchUp>;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  catchUp = createCatchUp();
});
afterEach(() => {
  updateSyncStatus({ offline: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const upToDate = () => new Response('[]', { headers: { 'electric-up-to-date': '' } });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A stream whose requests are answered, and whose rows are drawn, when the test says so. */
function stream(shape: string, { expected = true } = {}) {
  let caughtUp = () => {};
  let draw = () => {};
  let drawn = Promise.resolve();
  let settle: PromiseWithResolvers<Response>;
  const log = {
    onCaughtUp: (listener: () => void) => {
      caughtUp = listener;
    },
    shown: () => drawn,
  };
  catchUp.watch(shape, log, expected);
  const fetch = catchUp.follow(() => {
    settle = Promise.withResolvers();
    return settle.promise;
  });
  return {
    ask({ live = false, signal }: { live?: boolean; signal?: AbortSignal } = {}) {
      const query = live ? 'offset=1_0&live=true' : 'offset=1_0';
      fetch(`https://throw.example/api/shapes/${shape}?${query}`, { signal }).catch(() => {});
    },
    /** The server's answer. */
    async answer(response = upToDate()) {
      settle.resolve(response);
      await pass(0);
    },
    async fail() {
      settle.reject(new TypeError('Failed to fetch'));
      await pass(0);
    },
    holdRows() {
      drawn = new Promise((resolve) => {
        draw = resolve;
      });
    },
    async drawRows() {
      draw();
      await pass(0);
    },
    /** Electric's collection has committed the answer. */
    async commit() {
      caughtUp();
      await pass(0);
    },
    async catchUp() {
      await this.answer();
      await this.commit();
      this.ask({ live: true });
    },
  };
}

function setHidden(next: boolean) {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** A page that has everything, with one request held for changes. */
async function current(shape: string) {
  const tasks = stream(shape);
  tasks.ask();
  await tasks.catchUp();
  await pass(SHOW_AFTER_MS + GIVE_UP_MS);
  expect(catchUp.isShown()).toBe(false);
  return tasks;
}

it('shows on a cold start or reload until every stream has caught up, slow ones too', async () => {
  const [tasks, comments] = [stream('tasks'), stream('comments')];
  await pass(SHOW_AFTER_MS - 1);
  expect(catchUp.isShown()).toBe(false);
  await pass(1);
  expect(catchUp.isShown()).toBe(true);
  tasks.ask();
  comments.ask();
  await tasks.catchUp();
  await pass(10_000);
  expect(catchUp.isShown()).toBe(true);
  await comments.catchUp();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('shows nothing when everything arrives quickly', async () => {
  const seen = vi.fn();
  const tasks = stream('tasks');
  tasks.ask();
  await pass(SHOW_AFTER_MS - 100);
  await tasks.catchUp();
  for (let passed = 0; passed < 3000; passed += 50) {
    await pass(50);
    if (catchUp.isShown()) seen();
  }
  expect(seen).not.toHaveBeenCalled();
});

it('does not flash when the last answer comes just after it shows', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  await pass(SHOW_AFTER_MS + 10);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS - 20);
  expect(catchUp.isShown()).toBe(true);
  await pass(20);
  expect(catchUp.isShown()).toBe(false);
});

it('waits for the rows to be on screen, and for all parts of a long answer', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  await tasks.answer(new Response('[]'));
  tasks.ask();
  tasks.holdRows();
  await tasks.catchUp();
  await pass(5000);
  expect(catchUp.isShown()).toBe(true);
  await tasks.drawRows();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('stays quiet for changes that arrive later and for a renewed request', async () => {
  const tasks = await current('tasks');
  for (let round = 0; round < 3; round++) {
    await pass(20_000);
    await tasks.answer();
    await tasks.commit();
    tasks.ask({ live: true });
    expect(catchUp.isShown()).toBe(false);
  }
  // One request that is lost while the server can be reached is only sent again.
  await tasks.fail();
  tasks.ask({ live: true });
  await pass(SHOW_AFTER_MS + 1);
  expect(catchUp.isShown()).toBe(false);
});

it('shows after a return from the background', async () => {
  const tasks = await current('tasks');
  const pause = new AbortController();
  tasks.ask({ live: true, signal: pause.signal });
  setHidden(true);
  pause.abort();
  await tasks.fail();
  await pass(3_600_000);
  setHidden(false);
  tasks.ask();
  await pass(SHOW_AFTER_MS - 1);
  expect(catchUp.isShown()).toBe(false);
  await pass(1);
  expect(catchUp.isShown()).toBe(true);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('leaves a lost connection to its own state, and shows after it until the server is silent', async () => {
  const tasks = await current('tasks');
  updateSyncStatus({ offline: true });
  await tasks.fail();
  await pass(30_000);
  expect(catchUp.isShown()).toBe(false);
  tasks.ask({ live: true });
  updateSyncStatus({ offline: false });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  // It has a change, and brings it at once.
  await tasks.answer();
  await pass(SILENCE_MS + LINGER_MS);
  expect(catchUp.isShown()).toBe(true);
  await tasks.commit();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);

  tasks.ask({ live: true });
  updateSyncStatus({ offline: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS - 1);
  expect(catchUp.isShown()).toBe(true);
  await pass(1 + LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('does not take an answer that is slow to download for silence', async () => {
  const tasks = await current('tasks');
  updateSyncStatus({ offline: true });
  tasks.ask({ live: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS - 1);
  catchUp.downloading('https://throw.example/api/shapes/tasks?live=true');
  await pass(SILENCE_MS * 3);
  expect(catchUp.isShown()).toBe(true);
  await tasks.catchUp();
  await pass(LINGER_MS);
  expect(catchUp.isShown()).toBe(false);

  // A change that reaches a stream in sync is still nothing to mention, however slow it is.
  catchUp.downloading('https://throw.example/api/shapes/tasks?live=true');
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('is unsure once Electric calls off a held request that nobody answered', async () => {
  const tasks = await current('tasks');
  const lost = new AbortController();
  tasks.ask({ live: true, signal: lost.signal });
  await pass(45_000);
  lost.abort();
  await tasks.fail();
  tasks.ask({ live: true });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await pass(SILENCE_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('shows while a stream starts over', async () => {
  const tasks = await current('tasks');
  await tasks.answer(new Response('[]', { status: 409 }));
  tasks.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await tasks.catchUp();
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('ignores rows of an earlier answer once the stream asks anew', async () => {
  const tasks = stream('tasks');
  tasks.ask();
  tasks.holdRows();
  await tasks.answer();
  await tasks.commit();
  tasks.ask();
  await tasks.drawRows();
  await pass(5000);
  expect(catchUp.isShown()).toBe(true);
});

it('gives up on a stream that keeps failing, and mentions it again after a return', async () => {
  const tasks = stream('tasks');
  for (let tried = 0; tried < GIVE_UP_MS / 5000; tried++) {
    tasks.ask();
    await pass(5000);
    await tasks.answer(new Response(null, { status: 500 }));
  }
  await pass(LINGER_MS);
  tasks.ask();
  await pass(30_000);
  expect(catchUp.isShown()).toBe(false);
  setHidden(true);
  setHidden(false);
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
});

it('counts a stream an older server may lack only once it asks', async () => {
  const reminders = stream('reminders', { expected: false });
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(false);
  reminders.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
});

it('waits for no stream whose shape the server lacks', async () => {
  const tasks = await current('tasks');
  stream('reminders', { expected: false });
  const reads = stream('comment-reads', { expected: false });
  // The device still counts on a shape that the server no longer has.
  reads.ask();
  await pass(SHOW_AFTER_MS);
  expect(catchUp.isShown()).toBe(true);
  await reads.fail();
  catchUp.leaveOut('https://throw.example/api/shapes/comment-reads?offset=-1');
  await pass(MIN_SHOWN_MS);
  expect(catchUp.isShown()).toBe(false);

  tasks.ask({ live: true });
  updateSyncStatus({ offline: true });
  updateSyncStatus({ offline: false });
  await pass(SILENCE_MS + LINGER_MS);
  expect(catchUp.isShown()).toBe(false);
});

it('shows nothing without a collection, and passes other requests on', async () => {
  const response = new Response('[]');
  const fetch = catchUp.follow(async () => response);
  expect(await fetch('https://throw.example/api/shapes/tasks?offset=-1')).toBe(response);
  await pass(GIVE_UP_MS);
  expect(catchUp.isShown()).toBe(false);
});
