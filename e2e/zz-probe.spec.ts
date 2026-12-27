import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { test } from './fixtures';
import { shapeRows, signUp } from './helpers';

// TEMPORARY probe, never committed.
const OUT = process.env.PROBE_OUT;
const RATES = (process.env.PROBE_RATES ?? '1,1,1,2').split(',').map(Number);
const within = <T>(work: Promise<T>, ms: number) =>
  Promise.race([
    work.then(() => true).catch(() => false),
    new Promise<false>((r) => setTimeout(() => r(false), ms)),
  ]);

test('probe', async ({ page }, info) => {
  const rate = RATES[info.repeatEachIndex % RATES.length]!;
  const { headers } = await signUp(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Debugger.enable');
  await cdp.send('Performance.enable');
  if (rate > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate });
  const [workspace] = await shapeRows(page.request, 'workspaces', headers);
  for (const [name, position] of [['Kitchen', 'a0'], ['Garden', 'a1'], ['Shed', 'a2']] as const)
    await page.request.post('/api/projects', {
      headers,
      data: {
        id: randomUUID(), workspaceId: String(workspace?.id), name,
        key: name.slice(0, 3).toUpperCase(), color: 'teal', icon: null, position,
        statuses: ['backlog', 'active', 'done', 'cancelled'].map((category) => ({
          id: randomUUID(), name: category, category, position: 'a0', isDefault: true,
        })),
      },
    });
  const studio = randomUUID();
  await page.request.post('/api/workspaces', { headers, data: { id: studio, name: 'Studio', position: 'b0' } });
  await page.request.post('/api/projects', {
    headers,
    data: {
      id: randomUUID(), workspaceId: studio, name: 'Lighting', key: 'LIG', color: 'teal', icon: null, position: 'a0',
      statuses: ['backlog', 'active', 'done', 'cancelled'].map((category) => ({
        id: randomUUID(), name: category, category, position: 'a0', isDefault: true,
      })),
    },
  });
  const start = Date.now();
  await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
  const click = page
    .getByRole('dialog', { name: 'Projects' })
    .getByRole('button', { name: /^Workspace: / })
    .click()
    .then(() => Date.now() - start, () => -1);
  let clicked: number | undefined;
  void click.then((ms) => (clicked = ms));
  let result: Record<string, unknown> = { hang: false };
  let longest = 0;
  while (Date.now() - start < 15_000 && (clicked === undefined || Date.now() - start < 3000)) {
    const at = Date.now();
    const js = await within(page.evaluate(() => 1), 8000);
    const frame = js && (await within(page.evaluate(() => new Promise((r) => requestAnimationFrame(r))), 8000));
    longest = Math.max(longest, Date.now() - at);
    if (js && frame) { await new Promise((r) => setTimeout(r, 150)); continue; }
    const stacks: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const paused = new Promise((r) => cdp.once('Debugger.paused', (e) =>
        r(e.callFrames.slice(0, 40).map((f) => `${f.functionName}@${f.url.split('/').slice(-2).join('/')}:${f.location.lineNumber + 1}`))));
      await within(cdp.send('Debugger.pause'), 1000);
      stacks.push(await Promise.race([paused, new Promise((r) => setTimeout(() => r('no js to pause'), 1500))]));
      await within(cdp.send('Debugger.resume'), 500);
    }
    const metrics = await Promise.race([cdp.send('Performance.getMetrics'), new Promise((r) => setTimeout(() => r(null), 1000))]);
    const threads = execSync('ps -eLo pid,tid,pcpu,stat,wchan:24,comm --sort=-pcpu | head -25').toString();
    result = { threads, hang: js ? 'no frames' : 'no js', at: at - start, stacks, metrics };
    break;
  }
  const line = JSON.stringify({ rate, clicked, longest, ...result }, null, OUT ? 0 : 1);
  if (OUT) appendFileSync(OUT, `${line}\n`);
  else console.log(`PROBE ${JSON.stringify({ rate, clicked, longest, hang: result.hang })}`);
  if (result.hang) throw new Error(`FROZE ${line}`);
});
