import { randomUUID } from 'node:crypto';
import { boardAtRest, card, fixture, workspaceFixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { waitForCommentsSync } from './helpers';

/**
 * The task pane slides over some 25 painted frames, and dragging its edge renders the board at
 * every step. The columns beside it draw their cards again only when the board itself changes
 * (THR-384), which these tests see by counting redraws: how long they take says nothing here.
 * They find the cards by the component's name, which a production build shortens.
 */

/** Redraws a slide may cost a card: the open task changing is one, and a late sync may add some. */
const FEW = 3;

/**
 * Counts how often React draws each mounted card again, through the hook its developer tools use.
 * A component React skipped in a commit has no `PerformedWork` flag, or sits in a subtree that
 * commit left as it was.
 */
async function countRedraws(page: Page) {
  await page.addInitScript(() => {
    type Fiber = {
      type: unknown;
      flags: number;
      memoizedProps: { task?: { id: string } } | null;
      alternate: Fiber | null;
      child: Fiber | null;
      sibling: Fiber | null;
    };
    const PERFORMED_WORK = 1;
    const redraws: Record<string, number> = {};
    const walk = (first: Fiber | null) => {
      for (let fiber = first; fiber; fiber = fiber.sibling) {
        const { type, alternate, memoizedProps } = fiber;
        const id = memoizedProps?.task?.id;
        if (
          id &&
          alternate &&
          fiber.flags & PERFORMED_WORK &&
          typeof type === 'function' &&
          type.name === 'TaskCard'
        )
          redraws[id] = (redraws[id] ?? 0) + 1;
        if (fiber.child !== alternate?.child) walk(fiber.child);
      }
    };
    Object.assign(window, {
      cardRedraws: redraws,
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        renderers: new Map(),
        supportsFiber: true,
        inject: () => 1,
        onScheduleFiberRoot() {},
        onCommitFiberUnmount() {},
        onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current),
      },
    });
  });
}

/** The redraws of each card on the board, by its task's id, that `act` causes. */
async function redrawsOf(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const { cardRedraws } = window as unknown as { cardRedraws: Record<string, number> };
    for (const id of Object.keys(cardRedraws)) delete cardRedraws[id];
  });
  await act();
  return page.evaluate(
    () => (window as unknown as { cardRedraws: Record<string, number> }).cardRedraws,
  );
}

const pane = (page: Page) => page.locator('[data-task-pane-frame]');

/** Opens a card's task and closes it again, and drags the pane's edge while it is open. */
async function expectFewRedraws(page: Page, task: Locator, id: string) {
  await waitForCommentsSync(page);
  await boardAtRest(page);

  const opening = await redrawsOf(page, async () => {
    await task.click();
    await expect(pane(page)).toHaveCSS('opacity', '1');
    await boardAtRest(page);
  });
  // Its own card takes the open ring, which also shows that redraws are counted at all.
  expect(opening[id]).toBeGreaterThan(0);
  expect(Math.max(...Object.values(opening)), JSON.stringify(opening)).toBeLessThanOrEqual(FEW);

  const grip = page.getByRole('separator', { name: 'Resize task' });
  const before = (await pane(page).boundingBox())!.width;
  const at = (await grip.boundingBox())!;
  const y = at.y + at.height / 2;
  await page.mouse.move(at.x + at.width / 2, y);
  await page.mouse.down();
  const resizing = await redrawsOf(page, () =>
    page.mouse.move(at.x + at.width / 2 + 80, y, { steps: 20 }),
  );
  await page.mouse.up();
  await expect.poll(async () => (await pane(page).boundingBox())!.width).toBeLessThan(before - 40);
  expect(Math.max(0, ...Object.values(resizing)), JSON.stringify(resizing)).toBeLessThanOrEqual(
    FEW,
  );

  const closing = await redrawsOf(page, async () => {
    await task.click();
    await expect(pane(page)).toHaveCount(0);
  });
  expect(closing[id]).toBeGreaterThan(0);
  expect(Math.max(...Object.values(closing)), JSON.stringify(closing)).toBeLessThanOrEqual(FEW);
}

test('a task sliding open or resized does not draw the project board’s cards every frame', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  test.skip(isMobile, 'The task pane beside the board is desktop only.');
  await countRedraws(page);
  const { ids } = await fixture(page);
  await expectFewRedraws(page, card(page, 'Review this'), ids['Review this']!);
});

test('a task sliding open or resized does not draw the workspace board’s cards every frame', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  test.skip(isMobile, 'The task pane beside the board is desktop only.');
  await countRedraws(page);
  const { ids } = await workspaceFixture(page);
  await expectFewRedraws(page, card(page, 'Water tomatoes'), ids['Water tomatoes']!);
});

test('columns keep up with changes from elsewhere and folds beside an open task', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The task pane beside the board is desktop only.');
  await page.setViewportSize({ width: 1600, height: 900 });
  const { headers, ids, status } = await fixture(page);
  const patch = async (path: string, data: object) =>
    expect((await page.request.patch(path, { headers, data })).ok()).toBe(true);
  const column = (name: string) => page.locator(`[data-column="${status(name)}"]`);
  await card(page, 'Review this').click();
  await expect(card(page, 'Review this')).toHaveAttribute('aria-current', 'true');
  await expect(pane(page)).toHaveCSS('opacity', '1');

  // Another device moves a card, then renames, colors and reorders the column.
  await patch(`/api/tasks/${ids['Low priority']}`, {
    changeId: randomUUID(),
    changes: { statusId: { before: status('Build'), after: status('Review') } },
  });
  await expect(column('Review').getByRole('article')).toHaveCount(2);
  await patch(`/api/statuses/${status('Review')}`, {
    name: 'Checking',
    color: 'orange',
    position: 'Zz',
  });
  await expect(
    page.getByRole('button', { name: 'Collapse Checking column', exact: true }),
  ).toContainText('2');
  await expect(column('Review')).toHaveAttribute('data-column-color', 'orange');
  await expect
    .poll(() =>
      page.locator('[data-column]').evaluateAll((all) => all.map((one) => one.dataset.column)),
    )
    .toEqual([status('Review'), status('Build')]);

  // Folded and opened by hand.
  await page.getByRole('button', { name: 'Collapse Build column', exact: true }).click();
  await expect(column('Build')).toHaveAttribute('data-collapsed', '');
  await page.getByRole('button', { name: 'Expand Build column', exact: true }).click();
  await expect(column('Build').getByRole('article', { name: /Board parent$/ })).toBeVisible();

  // Another task takes the ring from the first one's card.
  await card(page, 'Earlier position').click();
  await expect(card(page, 'Earlier position')).toHaveAttribute('aria-current', 'true');
  await expect(card(page, 'Review this')).not.toHaveAttribute('aria-current', 'true');
});
