import { card, workspaceFixture } from './board-helpers';
import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

test('a press that focuses the description keeps its caret when the browser reports it late', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  await page.evaluate(async (id) => {
    const { saveDescription } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    const paragraph = (text: string) => ({
      type: 'paragraph',
      content: [{ type: 'text', text, styles: {} }],
    });
    saveDescription(id, [paragraph('First paragraph'), paragraph('Last paragraph')], null);
  }, fixture.ids['Bake bread']!);
  await card(page, 'Bake bread').click();
  const editor = page
    .getByLabel('Task', { exact: true })
    .locator('.bn-editor[contenteditable="true"]');
  const text = editor.getByText('Last paragraph', { exact: true });
  await expect(text).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // A busy browser moves the caret at once but sends `selectionchange` well after the focus
  // event. Its own is held back, so the editor settles its focus before it hears of the press.
  await page.evaluate(() => {
    window.addEventListener(
      'selectionchange',
      (event) => {
        if (!event.isTrusted) return;
        event.stopImmediatePropagation();
        setTimeout(() => {
          document.dispatchEvent(new Event('selectionchange'));
          document.documentElement.dataset.lateCaret = 'reported';
        }, 100);
      },
      true,
    );
  });
  await text.click();
  await expect(editor).toBeFocused();
  // By now ProseMirror's 20 ms focus timer has run too.
  await expect(page.locator('html')).toHaveAttribute('data-late-caret', 'reported');
  await page.keyboard.type('X');
  const paragraphs = editor.locator('[data-content-type="paragraph"]');
  await expect(paragraphs.nth(1)).toHaveText(/^L.*X.*h$/);
  await expect(paragraphs.first()).toHaveText('First paragraph');
});
