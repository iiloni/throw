import { type BrowserContext, expect, type Page, test } from './fixtures';

/** Opens the test's database in this tab, with the library the app keeps its rows in. */
const openDatabase = (page: Page) =>
  page.evaluate(async () => {
    const { openBrowserWASQLiteOPFSDatabase } = await import(
      /* @vite-ignore */ '/@id/@tanstack/browser-db-sqlite-persistence'
    );
    Object.assign(window, {
      database: await openBrowserWASQLiteOPFSDatabase({ databaseName: 'shared-test.sqlite' }),
    });
  });

const run = (page: Page, sql: string) =>
  page.evaluate(
    (sql) =>
      (
        window as unknown as { database: { execute: (sql: string) => Promise<unknown[]> } }
      ).database.execute(sql),
    sql,
  );

async function openTab(page: Page) {
  const tab = await page.context().newPage();
  await tab.goto('/login');
  await openDatabase(tab);
  return tab;
}

/** Runs `code` in every SQLite worker the tabs start from here on. */
const addToWorkers = (context: BrowserContext, code: string) =>
  context.route(/opfs-worker/, async (route) => {
    const response = await route.fetch();
    if (!response.headers()['content-type']?.includes('javascript'))
      return route.fulfill({ response });
    const body = `${await response.text()}\nif (globalThis.WorkerGlobalScope) {${code}}`;
    await route.fulfill({ response, body });
  });

/** Every transaction raises `n` in all rows, so rows that differ are from a half-finished one. */
const raiseAll = 'UPDATE t SET n = n + 1, filler = hex(randomblob(400))';
const values = (page: Page) => run(page, 'SELECT DISTINCT n FROM t');

for (const end of ['closes', 'reloads'] as const)
  test(`a tab that ${end} halfway through a save leaves the others a whole database`, async ({
    page,
    context,
    isMobile,
  }) => {
    test.skip(isMobile, 'The database does not depend on the layout.');
    // Pages go to the disk one at a time. Hold the saving tab between two of them, as a slow disk
    // does, so that it ends there every time.
    await addToWorkers(
      context,
      `
      const channel = new BroadcastChannel('slow-disk');
      let slow = false;
      channel.onmessage = ({ data }) => {
        if (data !== 'slow') return;
        slow = true;
        channel.postMessage('slowed');
      };
      const files = new WeakMap();
      const { createSyncAccessHandle } = FileSystemFileHandle.prototype;
      FileSystemFileHandle.prototype.createSyncAccessHandle = async function (...options) {
        const handle = await createSyncAccessHandle.apply(this, options);
        files.set(handle, this.name);
        return handle;
      };
      const { write } = FileSystemSyncAccessHandle.prototype;
      let pages = 0;
      FileSystemSyncAccessHandle.prototype.write = function (...data) {
        const written = write.apply(this, data);
        if (slow && files.get(this)?.endsWith('.sqlite') && ++pages === 5) {
          channel.postMessage('halfway');
          const start = performance.now();
          while (performance.now() - start < 10_000);
        }
        return written;
      };
      `,
    );
    const saving = await openTab(page);
    await run(saving, 'CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, filler TEXT)');
    await run(
      saving,
      `WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 200)
       INSERT INTO t SELECT id, 1, hex(randomblob(400)) FROM ids`,
    );
    // Only the tab that is open by now, so the other one saves at full speed.
    await saving.evaluate(() => {
      const channel = new BroadcastChannel('slow-disk');
      const slowed = new Promise<void>((resolve) => {
        channel.onmessage = ({ data }) => data === 'slowed' && resolve();
      });
      channel.postMessage('slow');
      return slowed;
    });
    const other = await openTab(page);
    expect(await values(other)).toEqual([{ n: 1 }]);

    await saving.evaluate((sql) => {
      const channel = new BroadcastChannel('slow-disk');
      const halfway = new Promise<void>((resolve) => {
        channel.onmessage = ({ data }) => data === 'halfway' && resolve();
      });
      const { database } = window as unknown as {
        database: { execute: (sql: string) => Promise<unknown[]> };
      };
      // Never answered: the tab ends first.
      void database.execute(sql).catch(() => {});
      return halfway;
    }, raiseAll);
    if (end === 'closes') await saving.close();
    else await saving.reload();

    expect(await values(other)).toEqual([{ n: 1 }]);
    await run(other, raiseAll);
    expect(await values(other)).toEqual([{ n: 2 }]);
    expect(await run(other, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });

test('a tab that others wait for hands the database over after a burst of statements', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The database does not depend on the layout.');
  // Given up after every statement instead, the database made three Firefox tabs that opened
  // together take many times as long as one. The holding tab's clock stands still here, so the
  // outcome does not depend on how fast the machine is.
  await addToWorkers(
    context,
    `
      const file = 'ahp:/shared-test.sqlite';
      const control = new BroadcastChannel('clock');
      const requests = new BroadcastChannel(file);
      let watched = false;
      let now;
      let taken = 0;
      let asked = 0;
      requests.onmessage = () => asked++;
      const clock = performance.now.bind(performance);
      performance.now = () => now ?? clock();
      const request = navigator.locks.request.bind(navigator.locks);
      navigator.locks.request = (name, ...rest) => {
        if (name === file) taken++;
        return request(name, ...rest);
      };
      control.onmessage = ({ data }) => {
        if (data === 'watch') watched = true;
        if (!watched) return;
        // A whole number, so that adding a limit to it comes to exactly that limit.
        if (data === 'stop') now = Math.ceil(clock());
        else if (typeof data === 'number') now += data;
        control.postMessage({ taken, asked });
      };
    `,
  );
  const holding = await openTab(page);
  /** Watches the only open tab, stops its clock, or moves that on. */
  const clock = (change: 'watch' | 'stop' | number) =>
    holding.evaluate((change) => {
      const control = new BroadcastChannel('clock');
      const answer = new Promise<{ taken: number; asked: number }>((resolve) => {
        control.onmessage = ({ data }) => resolve(data);
      });
      control.postMessage(change);
      return answer.finally(() => control.close());
    }, change);

  await run(holding, 'CREATE TABLE t (n INTEGER)');
  await clock('watch');
  const waiting = await openTab(page);
  await clock('stop');

  /** The holding tab takes the database, then the other one asks for it. */
  async function contend() {
    await run(holding, 'INSERT INTO t VALUES (1)');
    const before = await clock(0);
    let done = false;
    const answer = run(waiting, 'SELECT count(*) AS n FROM t').then((rows) => {
      done = true;
      return rows;
    });
    await expect.poll(async () => (await clock(0)).asked).toBeGreaterThan(before.asked);
    return { taken: before.taken, answer, isDone: () => done };
  }

  const busy = await contend();
  for (let i = 0; i < 20; i++) await run(holding, 'INSERT INTO t VALUES (1)');
  // Its time runs out halfway through a transaction, which it still finishes.
  await run(holding, 'BEGIN IMMEDIATE');
  await clock(100);
  await run(holding, 'INSERT INTO t VALUES (1)');
  expect((await clock(0)).taken).toBe(busy.taken);
  expect(busy.isDone()).toBe(false);
  await run(holding, 'COMMIT');
  expect(await busy.answer).toEqual([{ n: 22 }]);

  const idle = await contend();
  expect(idle.isDone()).toBe(false);
  // It has asked nothing for a while, well before its time is up.
  await clock(20);
  expect(await idle.answer).toEqual([{ n: 23 }]);
});
