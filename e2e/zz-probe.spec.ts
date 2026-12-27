import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures';
import { shapeRows, signUp } from './helpers';

// TEMPORARY probe on a throwaway branch, never merged. Has the board arrive behind the open
// switcher at varying moments, and says what the page runs if it stops answering.
test.use({ trace: 'off', screenshot: 'off' });
const TRIES = Number(process.env.PROBE_TRIES ?? 5);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const within = async <T>(work: Promise<T>, ms: number) =>
  Promise.race([work.catch((error) => `error ${error}`), pause(ms).then(() => null)]);

test('probe', async ({ browser }, info) => {
  test.setTimeout(TRIES * 60_000);
  const times: number[] = [];
  for (let attempt = 0; attempt < TRIES; attempt++) {
    // A cold start each time, as in the failed test. Every other one without a debugger.
    const context = await browser.newContext(info.project.use);
    const page = await context.newPage();
    const debug = attempt % 2 === 0;
    const { headers } = await signUp(page);
    const cdp = await context.newCDPSession(page);
    if (debug) await cdp.send('Debugger.enable');
    const post = async (url: string, data: object) =>
      expect((await page.request.post(url, { headers, data })).status()).toBe(201);
    const addProject = (workspaceId: string, name: string, position: string) =>
      post('/api/projects', {
        id: randomUUID(), workspaceId, name, key: name.slice(0, 3).toUpperCase(),
        color: 'teal', icon: null, position,
        statuses: ['backlog', 'active', 'done', 'cancelled'].map((category) => ({
          id: randomUUID(), name: category, category, position: 'a0', isDefault: true,
        })),
      });
    const [workspace] = await shapeRows(page.request, 'workspaces', headers);
    for (const [name, position] of [['Kitchen', 'a0'], ['Garden', 'a1'], ['Shed', 'a2']] as const)
      await addProject(String(workspace?.id), name, position);
    const studio = randomUUID();
    await post('/api/workspaces', { id: studio, name: 'Studio', position: 'b0' });
    await addProject(studio, 'Lighting', 'a0');
    const start = Date.now();
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    if (process.env.PROBE_FREEZE)
      await page.evaluate(() => {
        setTimeout(function deliberateFreeze() {
          for (const end = Date.now() + 40_000; Date.now() < end; );
        }, 200);
      });
    const click = page.getByRole('dialog', { name: 'Projects' }).getByRole('button', { name: /^Workspace: / }).click({ timeout: 30_000 });
    const clicked = await within(click.then(() => Date.now() - start), 10_000);
    if (typeof clicked !== 'number') {
      const answered = await within(page.evaluate(() => 1), 5000);
      const threads = execSync('ps -eLo pid,tid,pcpu,stat,wchan:24,comm --sort=-pcpu | head -20').toString();
      const stacks: unknown[] = [];
      for (let i = 0; debug && i < 6; i++) {
        const paused = new Promise((resolve) => cdp.once('Debugger.paused', (event) =>
          resolve(event.callFrames.slice(0, 60).map((f) => `${f.functionName}@${f.url.split('/').slice(-3).join('/')}:${f.location.lineNumber + 1}:${f.location.columnNumber}`))));
        void cdp.send('Debugger.pause').catch(() => {});
        stacks.push(await within(paused, 2000));
        await within(cdp.send('Debugger.resume'), 500);
        await pause(300);
      }
      throw new Error(`FROZE ${JSON.stringify({ attempt, debug, clicked, answered, stacks, threads }, null, 1)}`);
    }
    times.push(clicked);
    await context.close();
  }
  console.log(`PROBE ${JSON.stringify(times)}`);
});
