import { randomUUID } from 'node:crypto';
import { card, fixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForCommentsSync } from './helpers';

/**
 * Opening a task with a thread of rich comments straight into the expanded workspace
 * (THR-284). Each read-only comment shows its preview while the pane slides, then takes its
 * BlockNote editor. Taking all of them in one commit stalled the main thread for 400–500 ms
 * at the end of the slide; they now take their turns a painted frame apart, the latest (those
 * in view) first.
 */

const pane = (page: Page) => page.getByLabel('Task', { exact: true });
const thread = (page: Page) => page.locator('[data-task-timeline="pane"]');

const text = (value: string, styles: Record<string, boolean> = {}) => ({
  type: 'text',
  text: value,
  styles,
});

/** A comment's body: paragraphs and lists, a link, a mention, a task reference and code. */
function richComment(index: number, userId: string) {
  return [
    {
      type: 'paragraph',
      content: [
        text(`Update ${index + 1}: `, { bold: true }),
        text('the outbox replays every write in order after '),
        text('#BRD-1'),
        text(', as '),
        {
          type: 'link',
          href: `https://example.com/notes/${index + 1}`,
          content: [text('the notes')],
        },
        text(' say. Asking '),
        { type: 'link', href: `throw-mention:person:${userId}`, content: [text('@Owner')] },
        text(' to look.'),
      ],
      children: [],
    },
    ...['Refused writes are kept for review', 'Pending ones survive a reload', 'Order holds'].map(
      (item) => ({ type: 'bulletListItem', content: [text(item)], children: [] }),
    ),
    ...(index % 3 === 0
      ? [
          {
            type: 'codeBlock',
            props: { language: 'typescript' },
            content: [text(`const replayed${index} = await outbox.flush();`)],
            children: [],
          },
        ]
      : []),
    {
      type: 'paragraph',
      content: [text('The rest of the thread follows from here, one paragraph more.')],
      children: [],
    },
  ];
}

type Probe = {
  /** Each painted frame's time since the one before. */
  gaps: number[];
  /** How many comments took their editor in each frame. */
  mounts: number[];
  /** Whether the first comment to take its editor was in the thread's view. */
  firstInView: boolean | null;
  /** How far the thread rested from its end on each frame once it was laid out. */
  fromEnd: number[];
  /** The pane's width on each frame in which any of its editors (the description's too) mounted. */
  mountedAtWidth: number[];
  /** The pane's width on the last frame, where it rests. */
  restingWidth: number;
  mounted: number;
};

/**
 * Every painted frame from now until the activity pane's comments have all taken their
 * editors and half a second more has passed.
 */
function probeFrames(page: Page, comments: number) {
  return page.evaluate(
    (comments) =>
      new Promise<Probe>((resolve) => {
        const probe: Probe = {
          gaps: [],
          mounts: [],
          firstInView: null,
          fromEnd: [],
          mountedAtWidth: [],
          restingWidth: 0,
          mounted: 0,
        };
        const started = performance.now();
        const seen = new Set<Element>();
        const editors = new Set<Element>();
        let last = started;
        let doneAt = 0;
        const step = (now: number) => {
          probe.gaps.push(Math.round(now - last));
          last = now;
          const thread = document.querySelector<HTMLElement>('[data-task-timeline="pane"]');
          const frame = document.querySelector('[data-task-pane-frame]');
          const width = frame?.getBoundingClientRect().width ?? 0;
          let anyMounted = false;
          for (const editor of frame?.querySelectorAll('.bn-editor') ?? []) {
            if (editors.has(editor)) continue;
            editors.add(editor);
            anyMounted = true;
          }
          if (anyMounted) probe.mountedAtWidth.push(width);
          probe.restingWidth = width;
          let mounted = 0;
          for (const editor of thread?.querySelectorAll('.comment-body .bn-editor') ?? []) {
            if (seen.has(editor)) continue;
            seen.add(editor);
            mounted++;
            if (probe.firstInView === null && thread) {
              const box = editor.getBoundingClientRect();
              const view = thread.getBoundingClientRect();
              probe.firstInView = box.bottom > view.top && box.top < view.bottom;
            }
          }
          probe.mounts.push(mounted);
          if (seen.size > 0 && thread)
            probe.fromEnd.push(
              Math.round(thread.scrollHeight - thread.clientHeight - thread.scrollTop),
            );
          if (!doneAt && seen.size >= comments) doneAt = now;
          if ((doneAt && now - doneAt > 500) || now - started > 10_000) {
            probe.mounted = seen.size;
            return resolve(probe);
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    comments,
  );
}

test.describe('opening a commented task expanded', () => {
  test.skip(({ isMobile }) => isMobile, 'Only a desktop pane opens into the workspace');

  test('the comments take their editors without stalling a frame, the latest in view', async ({
    page,
    browser,
  }, testInfo) => {
    testInfo.annotations.push({ type: 'browser version', description: browser.version() });
    await page.setViewportSize({ width: 2266, height: 1288 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { headers, ids, user } = await fixture(page);
    const taskId = ids['Earlier position']!;
    const COMMENTS = 8;
    for (let index = 0; index < COMMENTS; index++) {
      const response = await page.request.post('/api/comments', {
        headers,
        data: { id: randomUUID(), taskId, body: richComment(index, user.id) },
      });
      expect(response.status(), await response.text()).toBe(201);
    }
    // Opens expanded, as it does once a task was expanded on this device.
    await page.evaluate(() => localStorage.setItem('throw-task-pane-expanded', 'true'));
    await page.reload();
    await expect(card(page, 'Earlier position')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    // Warm the editor's module and the comments' collections, as any earlier task would.
    await card(page, 'Review this').click();
    await expect(pane(page).locator('.bn-editor[contenteditable="true"]').first()).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    await page.locator('body').press('Escape');
    await expect(pane(page)).toHaveCount(0);

    // The frames measured are the opening's, not a wait for the comments to sync in.
    await waitForCommentsSync(page);
    const probe = probeFrames(page, COMMENTS);
    await card(page, 'Earlier position').click();
    const { gaps, mounts, firstInView, fromEnd, mountedAtWidth, restingWidth, mounted } =
      await probe;
    const stalls = gaps.filter((gap) => gap > 50);
    testInfo.annotations.push({
      type: 'frames',
      description: `worst gap ${Math.max(...gaps)} ms; gaps over 50 ms: ${stalls.join(', ') || 'none'}`,
    });
    expect(mounted).toBe(COMMENTS);
    // Taking every editor in one commit stalled a frame for 400–500 ms; each comment now takes
    // its own, the latest (in view) first.
    expect(Math.max(...mounts)).toBe(1);
    expect(firstInView).toBe(true);
    // No editor, the description's included, mounts while the pane is still sliding open: an
    // expanded pane's last hundredth is tens of pixels, and mounting there stuttered its tail.
    for (const width of mountedAtWidth) expect(width).toBeCloseTo(restingWidth, 0);
    // The thread stays at its end through every swap: no frame shows it pulled away.
    expect(Math.max(...fromEnd)).toBeLessThanOrEqual(1);

    // The thread rests at its end, with the latest comment in view.
    const scroller = thread(page);
    await expect
      .poll(() =>
        scroller.evaluate(
          (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    const latest = scroller.locator('.comment-body').last();
    await expect(latest).toBeInViewport();
    await expect(latest.getByText(`Update ${COMMENTS}:`)).toBeVisible();

    // Each comment is the read-only editor it always was: links, mentions, references, code.
    await expect(latest.locator('.bn-editor')).toHaveAttribute('contenteditable', 'false');
    await expect(latest.locator(`a[href="https://example.com/notes/${COMMENTS}"]`)).toBeVisible();
    await expect(latest.locator('.mention[data-mention="person"]')).toBeVisible();
    await expect(latest.locator('[data-task-ref="BRD-1"][role="link"]')).toBeVisible();
    const coded = scroller.locator('.comment-body').nth(6);
    // Its pill's actions stay hidden until a pointer or focus reaches it.
    await expect(coded.locator('button[aria-label="Copy snippet"]')).toBeAttached();
    await expect(coded.locator('button[aria-label="Download snippet"]')).toBeAttached();
    await expect(coded.locator('pre code span[style*="--code"]').first()).toBeAttached({
      timeout: APP_LOAD_TIMEOUT,
    });

    // Its right-click menu and editing in place.
    const menu = page.getByRole('menu', { name: 'Comment actions' });
    await latest.getByText('Order holds').click({ button: 'right' });
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Reply',
      'Add reaction',
      'Edit comment',
      'Delete comment',
    ]);
    await menu.getByRole('menuitem', { name: 'Edit comment' }).click();
    await expect(pane(page).getByRole('region', { name: 'Comment editor' })).toBeVisible();
  });
});
