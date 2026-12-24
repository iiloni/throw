import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, waitForCommentsSync } from './helpers';

/**
 * Serves a page with Open Graph tags from this worktree's app container, where the dev server
 * may fetch link previews from loopback (`LINK_PREVIEW_ALLOW_LOOPBACK`). Close it at the end.
 */
async function startPages() {
  const child = spawn('./scripts/dev.sh', ['exec', 'node', 'e2e/link-preview-pages.mjs'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, 'close');
  const port = await Promise.race([
    new Promise<number>((resolve) => {
      lines.on('line', (line) => {
        const started = z.object({ port: z.number() }).safeParse(JSON.parse(line));
        if (started.success) resolve(started.data.port);
      });
    }),
    exited.then(() => {
      throw new Error('The page server exited before it started');
    }),
  ]);
  return {
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    async close() {
      child.stdin.end();
      await exited;
    },
  };
}

const paragraph = (...content: object[]) => ({ type: 'paragraph', content, children: [] });
const text = (value: string) => ({ type: 'text', text: value, styles: {} });

async function previewRow(page: Page, headers: Record<string, string>, url: string) {
  const rows = await shapeRows(page.request, 'link-previews', headers);
  return rows.find((row) => row.url === url);
}

test('a web link in a task’s text previews in its side column or Links tab, refreshes, and previews as it is typed', async ({
  page,
  isMobile,
}) => {
  const pages = await startPages();
  try {
    const board = await fixture(page);
    const article = pages.url('/article');
    const taskId = randomUUID();
    const created = await page.request.post('/api/tasks', {
      headers: board.headers,
      data: {
        id: taskId,
        projectId: board.projectId,
        title: 'Read the field notes',
        statusId: board.status('Build'),
        priority: 3,
        position: 'a0',
        parentId: null,
        description: [
          paragraph(text('Background: '), {
            type: 'link',
            href: `${article}#notes`,
            content: [text('the notes')],
          }),
        ],
        descriptionVersion: randomUUID(),
      },
    });
    expect(created.status()).toBe(201);
    // A comment's link joins the description's, once however often it is written.
    const commented = await page.request.post('/api/comments', {
      headers: board.headers,
      data: {
        id: randomUUID(),
        taskId,
        body: [paragraph(text(`Same page: ${article} and the spec https://spec.invalid.example/`))],
      },
    });
    expect(commented.status()).toBe(201);

    // The server fetches the page, copies its image and icon, and finds its color.
    await expect
      .poll(async () => (await previewRow(page, board.headers, article))?.status, {
        timeout: 20_000,
      })
      .toBe('ready');
    const row = (await previewRow(page, board.headers, article))!;
    expect(row).toMatchObject({ title: 'Field notes, take 1', site_name: 'Pages' });
    expect(String(row.image_hash)).toMatch(/^[0-9a-f]{64}$/);
    // Nothing answers for the other address: it is saved as failed and shows as an address.
    await expect
      .poll(
        async () =>
          (await previewRow(page, board.headers, 'https://spec.invalid.example/'))?.status,
        { timeout: 20_000 },
      )
      .toBe('failed');

    await page.goto(`/w/${board.workspaceId}/p/${board.projectId}?view=board&task=${taskId}`);
    // The second link is only in the comment, whose stream opens last.
    await waitForCommentsSync(page);
    const pane = page.getByLabel('Task', { exact: true });
    let links: Locator;
    if (isMobile) {
      const tab = pane.getByRole('tab', { name: /^Links/ });
      await expect(tab).toHaveText(/Links · 2/, { timeout: APP_LOAD_TIMEOUT });
      if ((await tab.getAttribute('aria-expanded')) !== 'true') await tab.click();
      links = pane.getByRole('tabpanel').getByRole('region', { name: 'Web links' });
    } else {
      await page.setViewportSize({ width: 1440, height: 900 });
      await pane.getByRole('button', { name: 'Expand task' }).click();
      const column = pane.getByRole('complementary', { name: 'Task sidebar' });
      await expect(column).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
      links = column.getByRole('region', { name: 'Web links' });
    }
    const card = links.getByRole('article', { name: 'Field notes, take 1' });
    await expect(card).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(card).toContainText('Pages');
    await expect(card).toHaveAttribute('data-link-hue', /^\d+$/);
    await expect(card.getByRole('link')).toHaveAttribute('href', `${article}#notes`);
    // The images come from Throw's server, not the site, and load without a session header.
    const images = card.locator('img');
    await expect(images).toHaveCount(2);
    for (const image of await images.all()) {
      await expect(image).toHaveAttribute('src', /\/api\/link-previews\/assets\/[0-9a-f]{64}$/);
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
        .toBeGreaterThan(0);
    }
    const failed = links.getByRole('article', { name: 'spec.invalid.example' });
    await expect(failed).toHaveAttribute('data-link-status', 'failed');
    await expect(links.getByRole('article')).toHaveCount(2);
    await page.screenshot({ path: test.info().outputPath('link-previews.png') });

    // Refresh fetches the page again, which has changed since.
    await card.getByRole('button', { name: 'Link options' }).click();
    await page.getByRole('menuitem', { name: 'Refresh preview' }).click();
    await expect(links.getByRole('article', { name: 'Field notes, take 2' })).toBeVisible({
      timeout: 20_000,
    });

    // A link typed into the description previews while the task is still open, though the
    // description is saved only when it closes.
    const draftLink = pages.url('/article?draft');
    const editor = pane
      .getByRole('region', { name: 'Description', exact: true })
      .locator('[contenteditable="true"]');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(` and ${draftLink} too`);
    await expect(links.getByRole('article', { name: 'Field notes, take 3' })).toBeVisible({
      timeout: 20_000,
    });
    const saved = await shapeRows(page.request, 'tasks', board.headers);
    expect(JSON.stringify(saved.find((row) => row.id === taskId)?.description)).not.toContain(
      '?draft',
    );
  } finally {
    await pages.close();
  }
});
