import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { type McpOutput, type McpToolName, mcpTools } from '../packages/shared/src/mcp';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, shapeRows, signUp, waitForCommentsSync } from './helpers';

// Emoji reactions on comments (docs/data-model.md, "Comment reaction"): a person's from the
// task pane, and an agent's through MCP, shown apart.

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

function connect(token: string) {
  return connectMcp(token, 'Throw reactions test');
}

async function call<T extends McpToolName>(
  client: Client,
  name: T,
  args: Record<string, unknown>,
): Promise<McpOutput<T>> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return mcpTools[name].output.parse(result.structuredContent) as McpOutput<T>;
}

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const commentId = randomUUID();
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Reactions',
    key: 'REA',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses: STARTER_STATUSES.map((status) => ({
      ...status,
      id: randomUUID(),
      position: 'a0',
      isDefault: true,
    })),
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    title: 'Acknowledge me',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  await post('/api/comments', { id: commentId, taskId, body: body('Can someone look?') });
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  return { ...account, workspaceId, projectId, taskId, commentId, token };
}

/** Opens the fixture's task with its comment synced: the comments stream opens last. */
async function openTask(page: Page, f: Awaited<ReturnType<typeof fixture>>) {
  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board&task=${f.taskId}`);
  await waitForCommentsSync(page);
}

test('people and agents react to a comment, and a tap toggles the person’s own', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  const agent = await connect(f.token);
  // The agent acknowledges the comment before the person opens the task.
  const added = await call(agent, 'add_comment_reaction', { commentId: f.commentId, emoji: '👀' });
  expect(added.outcome).toBe('added');

  await openTask(page, f);
  const card = page.getByRole('article', { name: 'You commented' });
  await expect(card).toContainText('Can someone look?', { timeout: APP_LOAD_TIMEOUT });
  const eyes = card.getByRole('button', { name: /^Eyes, \d reactions?$/ });
  await expect(eyes).toHaveAccessibleName('Eyes, 1 reaction');
  await expect(eyes).toHaveAttribute('aria-pressed', 'false');

  // The person's tap joins the agent's reaction rather than replacing it.
  await eyes.click();
  await expect(eyes).toHaveAccessibleName('Eyes, 2 reactions');
  await expect(eyes).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => (await shapeRows(page.request, 'comment-reactions', f.headers)).length)
    .toBe(2);
  await eyes.click();
  await expect(eyes).toHaveAccessibleName('Eyes, 1 reaction');
  await expect(eyes).toHaveAttribute('aria-pressed', 'false');

  await card.getByRole('button', { name: 'Add reaction', exact: true }).click();
  if (isMobile) {
    // A finger has no hover, so the picker in place also says who reacted.
    await expect(card.getByRole('list', { name: 'Who reacted' })).toContainText(
      'Throw Orchestrator',
    );
    await card.getByRole('button', { name: 'Party', exact: true }).click();
  } else {
    await page
      .getByRole('dialog', { name: 'Add reaction' })
      .getByRole('button', { name: 'Party' })
      .click();
    await eyes.hover();
    // The token acts as an agent named like it, which names the reaction once the device knows it.
    await expect(page.getByRole('tooltip')).toContainText('Reacted with 👀: Throw Orchestrator');
  }
  const party = card.getByRole('button', { name: 'Party, 1 reaction' });
  await expect(party).toHaveAttribute('aria-pressed', 'true');

  // The agent sees both, its own marked, and takes its reaction back.
  // Once the person's write reaches the server.
  await expect
    .poll(
      async () => (await call(agent, 'get_task', { task: f.taskId })).comments.items[0]!.reactions,
    )
    .toEqual([
      expect.objectContaining({ emoji: '👀', count: 1, byYou: true }),
      expect.objectContaining({ emoji: '🎉', count: 1, byYou: false }),
    ]);
  expect(
    await call(agent, 'remove_comment_reaction', { commentId: f.commentId, emoji: '👀' }),
  ).toMatchObject({ outcome: 'removed' });
  await expect(eyes).toHaveCount(0);
  await expect(party).toBeVisible();
  await agent.close();
});

test('agents sharing one token react as themselves, named and marked on the pill (THR-238)', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  for (const [name, color] of [
    ['Reviewer', 'violet'],
    ['Builder', 'amber'],
  ]) {
    const made = await page.request.post('/api/agents', {
      headers: f.headers,
      data: { workspaceId: f.workspaceId, name, color },
    });
    expect(made.status(), await made.text()).toBe(201);
  }
  const shared = await page.request.post('/api/mcp-tokens', {
    headers: f.headers,
    data: { name: 'Harness', workspaceId: f.workspaceId, agentScope: 'all', agent: null },
  });
  expect(shared.status(), await shared.text()).toBe(201);
  const harness = await connect(createMcpTokenResponseSchema.parse(await shared.json()).token);
  for (const asAgent of ['Reviewer', 'Builder'])
    expect(
      await call(harness, 'add_comment_reaction', { commentId: f.commentId, emoji: '👀', asAgent }),
    ).toMatchObject({ outcome: 'added' });
  await harness.close();

  await openTask(page, f);
  const card = page.getByRole('article', { name: 'You commented' });
  const eyes = card.getByRole('button', { name: 'Eyes, 2 reactions' });
  await expect(eyes).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // Each agent's mark rides on the pill, in its color.
  await expect(eyes.locator('[data-color="violet"]')).toBeVisible();
  await expect(eyes.locator('[data-color="amber"]')).toBeVisible();
  if (isMobile) {
    await card.getByRole('button', { name: 'Add reaction', exact: true }).click();
    await expect(card.getByRole('list', { name: 'Who reacted' })).toContainText(
      'Reviewer, Builder',
    );
  } else {
    await eyes.hover();
    await expect(page.getByRole('tooltip')).toContainText('Reacted with 👀: Reviewer, Builder');
  }
});

type Frame = {
  card: number;
  eyes: number | null;
  add: number | null;
  /** The leaving Thumbs up pill's opacity while it is still in the document. */
  leaving: number | null;
};

/**
 * The card's height and where its Eyes pill and Add reaction button sit, every painted frame,
 * until ten in a row leave them alone. Motion steps by painted frames, so on a busy machine
 * `act` can be over before the frames that show what it did.
 *
 * The leaving pill's fade is the browser's own and runs by the clock, so one held-up frame could
 * skip all of it while the slide had barely moved on. It is stepped here by painted frames too,
 * by as much as Motion steps the slide at most (`MAX_FRAME_MS` in `lib/motion.ts`).
 */
async function sampleFrames(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const frames: Frame[] = [];
    const store = window as unknown as { frames: Frame[]; sampling: number };
    store.frames = frames;
    const left = (card: Element, selector: string) =>
      card.querySelector(selector)?.getBoundingClientRect().left ?? null;
    const faded = new WeakMap<Animation, number>();
    const stepFade = (fade: Animation, elapsed: number) => {
      fade.pause();
      const at = (faded.get(fade) ?? 0) + Math.min(elapsed, 40);
      faded.set(fade, at);
      if (at < Number(fade.effect!.getComputedTiming().endTime)) fade.currentTime = at;
      else fade.finish();
    };
    let last = performance.now();
    const tick = () => {
      const card = document.querySelector('article[aria-label="You commented"]');
      const now = performance.now();
      const thumbs = card?.querySelector('button[aria-label^="Thumbs up,"]')?.closest('span');
      for (const fade of thumbs?.getAnimations() ?? []) stepFade(fade, now - last);
      last = now;
      if (card)
        frames.push({
          card: card.getBoundingClientRect().height,
          eyes: left(card, 'button[aria-label^="Eyes,"]'),
          add: left(card, 'div > span > button[aria-label="Add reaction"]'),
          leaving: (() => {
            const item = card.querySelector('button[aria-label^="Thumbs up,"]')?.closest('span');
            return item ? Number(getComputedStyle(item).opacity) : null;
          })(),
        });
      store.sampling = requestAnimationFrame(tick);
    };
    tick();
  });
  await act();
  return page.evaluate(
    () =>
      new Promise<Frame[]>((resolve) => {
        const store = window as unknown as { frames: Frame[]; sampling: number };
        let last = '';
        let still = 0;
        const step = () => {
          const now = JSON.stringify(store.frames.at(-1));
          still = now === last ? still + 1 : 0;
          last = now;
          if (still < 10) return void requestAnimationFrame(step);
          cancelAnimationFrame(store.sampling);
          resolve(store.frames);
        };
        requestAnimationFrame(step);
      }),
  );
}

/** Whether `values` pass through the ground between their first and last, one way only. */
function glides(values: number[]) {
  const from = values[0]!;
  const to = values.at(-1)!;
  const between = values.some((v) => Math.min(from, to) + 2 < v && v < Math.max(from, to) - 2);
  const oneWay = values.every(
    (v, i) => i === 0 || (to > from ? v >= values[i - 1]! - 0.5 : v <= values[i - 1]! + 0.5),
  );
  return { moved: Math.abs(to - from), between, oneWay };
}

test('removing a reaction slides the rest into place, and the last one folds its row', async ({
  page,
}) => {
  const f = await fixture(page);
  for (const emoji of ['👍', '👀'])
    expect(
      (
        await page.request.post('/api/comment-reactions', {
          headers: f.headers,
          data: { id: randomUUID(), commentId: f.commentId, emoji },
        })
      ).status(),
    ).toBe(201);
  await openTask(page, f);
  const card = page.getByRole('article', { name: 'You commented' });
  const thumbs = card.getByRole('button', { name: 'Thumbs up, 1 reaction' });
  const eyes = card.getByRole('button', { name: 'Eyes, 1 reaction' });
  await expect(eyes).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await card.scrollIntoViewIfNeeded();
  // Let the pane and the comment finish arriving.
  await expect
    .poll(async () => {
      const before = await card.boundingBox();
      await page.waitForTimeout(150);
      return JSON.stringify(before) === JSON.stringify(await card.boundingBox());
    })
    .toBe(true);

  const sliding = await sampleFrames(page, async () => {
    await thumbs.click();
    await expect(thumbs).toHaveCount(0);
    await page.waitForTimeout(300);
  });
  // Eyes and the Add button slide left into the gap, and the card keeps its height.
  for (const key of ['eyes', 'add'] as const) {
    const slide = glides(sliding.map((frame) => frame[key]!));
    expect(slide.moved, key).toBeGreaterThan(20);
    expect(slide.between, key).toBe(true);
    expect(slide.oneWay, key).toBe(true);
  }
  expect(
    Math.max(...sliding.map((f) => f.card)) - Math.min(...sliding.map((f) => f.card)),
  ).toBeLessThan(1);
  // The rest slide while the pill fades, not after: some frame has the Eyes pill partway
  // along while the leaving pill is still visibly there.
  const eyesFrom = sliding[0]!.eyes!;
  const eyesTo = sliding.at(-1)!.eyes!;
  expect(
    sliding.some(
      (frame) =>
        frame.leaving !== null &&
        frame.leaving > 0.05 &&
        frame.leaving < 0.95 &&
        Math.abs(frame.eyes! - eyesFrom) > 4 &&
        Math.abs(frame.eyes! - eyesTo) > 4,
    ),
  ).toBe(true);

  const folding = await sampleFrames(page, async () => {
    await eyes.click();
    await expect(eyes).toHaveCount(0);
    // The row's own button goes with it; the header's stands in once there are none.
    await expect(card.getByRole('button', { name: 'Add reaction' })).toHaveCount(1);
    await page.waitForTimeout(300);
  });
  // The card gives up the row's room over several frames, never growing back, and no frame
  // takes a large part of it at once.
  const heights = folding.map((frame) => frame.card);
  const fold = glides(heights);
  const steps = heights.slice(1).map((height, i) => heights[i]! - height);
  expect(Math.max(...steps)).toBeLessThan(fold.moved / 3);
  expect(fold.moved).toBeGreaterThan(24);
  expect(fold.between).toBe(true);
  expect(fold.oneWay).toBe(true);
  expect(
    folding.filter(
      (frame) => frame.card < folding[0]!.card - 2 && frame.card > folding.at(-1)!.card + 2,
    ).length,
  ).toBeGreaterThan(2);
});

test('the first reaction opens the row and removing it folds the row, smoothly both ways', async ({
  page,
  isMobile,
}) => {
  // A phone picks in place, which moves the card's height with it; the fold is covered above.
  test.skip(isMobile, 'The desktop picker leaves the row the only thing changing height.');
  const f = await fixture(page);
  await openTask(page, f);
  const card = page.getByRole('article', { name: 'You commented' });
  await expect(card).toContainText('Can someone look?', { timeout: APP_LOAD_TIMEOUT });
  await card.scrollIntoViewIfNeeded();
  await expect
    .poll(async () => {
      const before = await card.boundingBox();
      await page.waitForTimeout(150);
      return JSON.stringify(before) === JSON.stringify(await card.boundingBox());
    })
    .toBe(true);
  const smooth = (frames: Frame[]) => {
    const heights = frames.map((frame) => frame.card);
    const run = glides(heights);
    const steps = heights.slice(1).map((height, i) => Math.abs(height - heights[i]!));
    expect(run.moved).toBeGreaterThan(24);
    expect(run.between).toBe(true);
    expect(run.oneWay).toBe(true);
    expect(Math.max(...steps)).toBeLessThan(run.moved / 3);
  };

  await card.hover();
  await card.getByRole('button', { name: 'Add reaction', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add reaction' });
  const eyes = card.getByRole('button', { name: 'Eyes, 1 reaction' });
  smooth(
    await sampleFrames(page, async () => {
      await picker.getByRole('button', { name: 'Eyes' }).click();
      await expect(eyes).toBeVisible();
      await page.waitForTimeout(700);
    }),
  );
  smooth(
    await sampleFrames(page, async () => {
      await eyes.click();
      await expect(eyes).toHaveCount(0);
      await page.waitForTimeout(700);
    }),
  );
});
