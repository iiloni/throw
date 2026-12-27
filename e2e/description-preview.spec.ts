import { randomUUID } from 'node:crypto';
import { codeOf } from './builds';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp, waitForCommentsSync } from './helpers';

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
const long =
  'Prepare the launch checklist, confirm the release notes with the team and check that every screenshot in the store listing matches the current design.';

// Every block a description can hold, with text long enough to wrap, so a preview that sets a
// marker, indent or table cell a little differently from the editor wraps differently too.
const everyBlock = [
  { type: 'heading', props: { level: 1 }, content: text('Launch') },
  { type: 'heading', props: { level: 2 }, content: text('Before the release') },
  { type: 'heading', props: { level: 3 }, content: text(long) },
  {
    type: 'paragraph',
    content: [
      ...text(`${long} See https://example.com/a/very/long/address/that/has/no/spaces/at/all `),
      { type: 'text', text: 'inline code', styles: { code: true } },
    ],
  },
  { type: 'bulletListItem', content: text(long) },
  {
    type: 'bulletListItem',
    content: text('Nested'),
    children: [{ type: 'bulletListItem', content: text(long) }],
  },
  { type: 'paragraph', content: text('Steps') },
  { type: 'numberedListItem', content: text(long) },
  { type: 'numberedListItem', content: text('Second') },
  { type: 'checkListItem', props: { checked: true }, content: text(long) },
  { type: 'checkListItem', props: { checked: false }, content: text('Open') },
  { type: 'quote', content: text(long) },
  { type: 'paragraph', content: [] },
  { type: 'divider' },
  {
    type: 'codeBlock',
    props: { language: 'typescript' },
    content: text('const launch = true;\nconst notes = 2;'),
  },
  {
    type: 'table',
    content: {
      type: 'tableContent',
      rows: [{ cells: [text('Name'), text('Value')] }, { cells: [text('Alpha'), text(long)] }],
    },
  },
  {
    type: 'table',
    content: {
      type: 'tableContent',
      columnWidths: [80, null, 200],
      headerRows: 1,
      rows: [
        { cells: [text('A'), text('B'), text('C')] },
        {
          cells: [
            { type: 'tableCell', props: { colspan: 2 }, content: text(long) },
            { type: 'tableCell', props: {}, content: [] },
          ],
        },
      ],
    },
  },
  { type: 'paragraph', content: text(long) },
];

const tasks: Record<string, unknown[] | null> = {
  'Every block': everyBlock,
  'One paragraph': [{ type: 'paragraph', content: text(long) }],
  'Ends on an empty line': [
    { type: 'paragraph', content: text('Text') },
    { type: 'paragraph', content: [] },
  ],
  Blank: null,
};

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace?.id);
  const projectId = randomUUID();
  const statuses = (['backlog', 'active', 'done', 'cancelled'] as const).map((category) => ({
    id: randomUUID(),
    name: category === 'active' ? 'Working' : category,
    category,
    position: 'a0',
    isDefault: true,
  }));
  expect(
    (
      await page.request.post('/api/projects', {
        headers: account.headers,
        data: {
          id: projectId,
          workspaceId,
          name: 'Preview',
          key: 'PRE',
          color: 'teal',
          icon: null,
          position: 'a0',
          statuses,
        },
      })
    ).status(),
  ).toBe(201);
  let position = 0;
  for (const [title, description] of Object.entries(tasks)) {
    const id = randomUUID();
    expect(
      (
        await page.request.post('/api/tasks', {
          headers: account.headers,
          data: {
            id,
            projectId,
            title,
            statusId: statuses[1]!.id,
            priority: 3,
            position: `a${position++}`,
            parentId: null,
            description,
            descriptionVersion: description ? randomUUID() : null,
          },
        })
      ).status(),
    ).toBe(201);
    // A posted comment is drawn by the same preview, and is as tall as its text.
    expect(
      (
        await page.request.post('/api/comments', {
          headers: account.headers,
          data: {
            id: randomUUID(),
            taskId: id,
            body: [{ type: 'paragraph', content: text('Ok') }],
          },
        })
      ).status(),
    ).toBe(201);
  }
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=board`);
  await expect(page.getByRole('article', { name: 'PRE-1 Every block', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.evaluate(() => document.fonts.ready);
}

type Frame = {
  editor: boolean;
  /** Offsets from the description's top: the title above it and what lies below it. */
  title: number;
  height: number;
  subtasks: number;
  tabs: number;
  /** The foot of a posted comment's text. */
  comments: number;
  blocks: [number, number][];
};

/** Opens a task while recording, every frame, where its parts lie around the description. */
async function open(page: Page, title: string) {
  await page.evaluate(() => {
    const record = window as unknown as { frames: Frame[]; recording: boolean };
    record.frames = [];
    record.recording = true;
    const tick = () => {
      if (!record.recording) return;
      const section = document.querySelector('section[id^="description-"]');
      const pane = section?.closest('[aria-label="Task"]');
      const top = (element: Element | null | undefined) =>
        element ? element.getBoundingClientRect().top - section!.getBoundingClientRect().top : NaN;
      const bottom = (element: Element | null) =>
        element
          ? element.getBoundingClientRect().bottom - section!.getBoundingClientRect().top
          : NaN;
      if (section && pane) {
        const editor = section.querySelector('.bn-editor');
        const blocks = editor
          ? editor.querySelectorAll(':scope > .bn-block-group > .bn-block-outer')
          : section.querySelectorAll('.description-preview > .description-preview-block');
        record.frames.push({
          editor: Boolean(editor),
          title: top(pane.querySelector('[aria-label="Task title"]')),
          height: section.getBoundingClientRect().height,
          subtasks: top(pane.querySelector('section[aria-label="Subtasks"] h2')),
          tabs: top(pane.querySelector('[role="tablist"]')),
          comments: bottom(pane.querySelector('.comment-body')),
          blocks: [...blocks].map((block) => [top(block), block.getBoundingClientRect().height]),
        });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole('article', { name: new RegExp(`^PRE-\\d+ ${title}$`) }).click();
  await expect(page.locator('section[id^="description-"] .bn-editor')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  // Long enough for a late stylesheet, font or editor plugin to move something.
  await page.waitForTimeout(700);
  return page.evaluate(() => {
    const record = window as unknown as { frames: Frame[]; recording: boolean };
    record.recording = false;
    return record.frames;
  });
}

function expectSteady(frames: Frame[], label: string, synced: boolean) {
  const preview = frames.filter((frame) => !frame.editor);
  const editor = frames.filter((frame) => frame.editor);
  // The preview shows while the task opens, and the editor replaces it once it has.
  expect(preview.length, `${label}: preview frames`).toBeGreaterThan(0);
  expect(editor.length, `${label}: editor frames`).toBeGreaterThan(0);
  const rest = editor.at(-1)!;
  for (const [index, frame] of [preview.at(-1)!, ...editor].entries()) {
    const at = `${label}, ${index === 0 ? 'the preview' : `editor frame ${index}`}`;
    for (const key of ['title', 'height', 'subtasks', 'tabs', 'comments'] as const) {
      // Comments may still be syncing while a task first opens.
      if (key === 'comments' && Number.isNaN(frame[key]) && !synced) continue;
      expect(
        Math.abs(frame[key] - rest[key]),
        `${at}: ${key} ${frame[key]} → ${rest[key]}`,
      ).toBeLessThanOrEqual(1);
    }
    expect(frame.blocks.length, `${at}: blocks`).toBe(rest.blocks.length);
    frame.blocks.forEach(([top, height], block) => {
      const [restTop, restHeight] = rest.blocks[block]!;
      expect(Math.abs(top - restTop), `${at}: block ${block} top`).toBeLessThanOrEqual(1);
      expect(Math.abs(height - restHeight), `${at}: block ${block} height`).toBeLessThanOrEqual(1);
    });
  }
}

async function close(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator('section[id^="description-"]')).toHaveCount(0);
}

test('the description editor takes the preview’s place without moving anything', async ({
  page,
}) => {
  // It opens eight tasks in all, which takes most of the usual limit on a busy machine.
  test.slow();
  await fixture(page);
  const editor = codeOf(
    '/src/components/DescriptionEditor/DescriptionEditor.tsx',
    'DescriptionEditor',
  );
  let loaded = false;
  page.on('request', (request) => {
    if (editor.test(request.url())) loaded = true;
  });
  // The first task opened loads the editor and BlockNote's stylesheet while it opens.
  expect(loaded).toBe(false);
  for (const title of Object.keys(tasks)) {
    expectSteady(await open(page, title), `first open of ${title}`, false);
    await close(page);
  }
  expect(loaded).toBe(true);
  // Reopened, a task has its comment from the start.
  await waitForCommentsSync(page);
  for (const title of Object.keys(tasks)) {
    expectSteady(await open(page, title), `reopening ${title}`, true);
    await close(page);
  }
});
