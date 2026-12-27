import { randomUUID } from 'node:crypto';
import { settled } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp, switcherItem } from './helpers';

type Headers = Record<string, string>;

const STATUSES = [
  ['Ideas', 'backlog'],
  ['Doing', 'active'],
  ['Done', 'done'],
  ['Dropped', 'cancelled'],
] as const;

async function addProject(
  page: Page,
  headers: Headers,
  workspaceId: string,
  name: string,
  position: string,
) {
  const id = randomUUID();
  const response = await page.request.post('/api/projects', {
    headers,
    data: {
      id,
      workspaceId,
      name,
      key: name.slice(0, 3).toUpperCase(),
      color: 'teal',
      icon: null,
      position,
      statuses: STATUSES.map(([status, category]) => ({
        id: randomUUID(),
        name: status,
        category,
        position: 'a0',
        isDefault: true,
      })),
    },
  });
  expect(response.status()).toBe(201);
  return id;
}

async function addWorkspace(page: Page, headers: Headers, name: string, position: string) {
  const id = randomUUID();
  const response = await page.request.post('/api/workspaces', {
    headers,
    data: { id, name, position },
  });
  expect(response.status()).toBe(201);
  return id;
}

/** The signed-in user's Personal workspace with three projects, in order. */
async function setUp(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace?.id);
  for (const [name, position] of [
    ['Kitchen', 'a0'],
    ['Garden', 'a1'],
    ['Shed', 'a2'],
  ] as const)
    await addProject(page, account.headers, workspaceId, name, position);
  return { ...account, workspaceId };
}

/** Names in the order the server keeps them. */
async function serverOrder(page: Page, shape: string, headers: Headers, workspaceId?: string) {
  const rows = await shapeRows(page.request, shape, headers);
  return rows
    .filter((row) => !workspaceId || row.workspace_id === workspaceId)
    .sort((a, b) => {
      const [x, y] = [String(a.position), String(b.position)];
      return x < y ? -1 : x > y ? 1 : 0;
    })
    .map((row) => row.name);
}

/**
 * Drags `row` with the mouse until its middle is just past `target`'s top edge, after holding
 * it until it lifts, or straight away when `hold` is false. A page's view transition takes the
 * pointer while it runs, so the drag waits for one to finish.
 */
async function dragAbove(page: Page, row: Locator, target: Locator, hold = true) {
  await page.waitForFunction(
    () =>
      !document
        .getAnimations()
        .some((animation) =>
          (animation.effect as KeyframeEffect | null)?.pseudoElement?.startsWith(
            '::view-transition',
          ),
        ),
  );
  const from = (await (await settled(row)).boundingBox())!;
  const to = (await (await settled(target)).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  if (hold) await expect(page.locator('[data-rail-lifted]')).toHaveCount(1);
  await page.mouse.move(from.x + from.width / 2, to.y + 4, { steps: 16 });
  await page.mouse.up();
}

const rail = (page: Page) => page.getByRole('complementary', { name: 'Navigation rail' });
const railProjects = (page: Page) =>
  rail(page).getByRole('navigation', { name: 'Projects' }).locator('[data-rail-project]');

test.describe('the desktop rail', () => {
  test.skip(({ isMobile }) => isMobile, 'The rail is desktop navigation');
  test.beforeEach(({ page }) => page.setViewportSize({ width: 1366, height: 900 }));

  test('drags a held project into a new place, and a click still opens one', async ({ page }) => {
    const { headers, workspaceId } = await setUp(page);
    const names = () =>
      railProjects(page).evaluateAll((rows) => rows.map((row) => row.textContent));
    await expect.poll(names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['Kitchen', 'Garden', 'Shed']);
    const link = (name: string) => rail(page).getByRole('link', { name, exact: true });
    await link('Garden').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Garden');
    const url = page.url();

    // A press that moves off at once is not a drag.
    await dragAbove(page, link('Shed'), link('Kitchen'), false);
    await expect(page.locator('[data-rail-lifted]')).toHaveCount(0);
    expect(await names()).toEqual(['Kitchen', 'Garden', 'Shed']);
    expect(page.url()).toBe(url);

    await dragAbove(page, link('Shed'), link('Kitchen'));
    await expect.poll(names).toEqual(['Shed', 'Kitchen', 'Garden']);
    // Letting go of a drag opens nothing.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Garden');
    expect(page.url()).toBe(url);
    await expect
      .poll(() => serverOrder(page, 'projects', headers, workspaceId))
      .toEqual(['Shed', 'Kitchen', 'Garden']);

    // Collapsed, the icons drag the same way.
    await rail(page).getByRole('button', { name: 'Collapse navigation' }).click();
    await expect(rail(page)).toHaveAttribute('data-expanded', 'false');
    await dragAbove(page, link('Garden'), link('Kitchen'));
    await expect.poll(names).toEqual(['Shed', 'Garden', 'Kitchen']);
    await expect
      .poll(() => serverOrder(page, 'projects', headers, workspaceId))
      .toEqual(['Shed', 'Garden', 'Kitchen']);
    await link('Kitchen').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kitchen');

    // A keyboard moves one from its menu.
    await link('Kitchen').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move up', exact: true }).click();
    await expect.poll(names).toEqual(['Shed', 'Kitchen', 'Garden']);
    await page.reload();
    await expect.poll(names, { timeout: APP_LOAD_TIMEOUT }).toEqual(['Shed', 'Kitchen', 'Garden']);
  });

  test('drags a workspace into a new place in the workspace menu', async ({ page }) => {
    const { headers } = await setUp(page);
    await addWorkspace(page, headers, 'Studio', 'b0');
    await addWorkspace(page, headers, 'Office', 'c0');
    const menu = () => page.getByRole('menu');
    const open = () => rail(page).getByRole('button', { name: 'Switch workspace' }).click();
    const names = () =>
      menu()
        .locator('[data-workspace-order] [role="menuitem"]')
        .evaluateAll((rows) => rows.map((row) => row.textContent));
    await open();
    await expect
      .poll(names, { timeout: APP_LOAD_TIMEOUT })
      .toEqual(['Personal', 'Studio', 'Office']);
    const item = (name: string) => menu().getByRole('menuitem', { name, exact: true });
    await dragAbove(page, item('Office'), item('Personal'));
    await expect.poll(names).toEqual(['Office', 'Personal', 'Studio']);
    // Letting go switches nothing: the menu stays open over the workspace it was on.
    await expect(menu()).toBeVisible();
    await expect(item('Personal')).toContainText('Personal');
    const url = page.url();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kitchen');
    expect(page.url()).toBe(url);
    await expect
      .poll(() => serverOrder(page, 'workspaces', headers))
      .toEqual(['Office', 'Personal', 'Studio']);
    await open();
    await item('Studio').click();
    await expect(page.getByRole('heading', { name: 'Your first project' })).toBeVisible();
  });
});

async function openWorkspaceSettings(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    await (await switcherItem(page, 'Workspace settings', { workspace: true })).click();
  } else {
    await rail(page).getByRole('button', { name: 'Switch workspace' }).click();
    await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
    // Once closed it gives the focus back to its button, which would take it from a row's handle.
    await expect(page.getByRole('menu')).toHaveCount(0);
  }
  await expect(page.getByLabel('Workspace name', { exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
}

test('workspace settings reorder projects and workspaces from the keyboard', async ({
  page,
  isMobile,
}) => {
  const { headers, workspaceId } = await setUp(page);
  await addWorkspace(page, headers, 'Studio', 'b0');
  await openWorkspaceSettings(page, isMobile);
  const projects = page.getByRole('list', { name: 'Project order' });
  await expect(projects.getByRole('listitem')).toHaveText(['Kitchen', 'Garden', 'Shed']);
  await page.getByRole('button', { name: 'Reorder Shed' }).focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(projects.getByRole('listitem')).toHaveText(['Shed', 'Kitchen', 'Garden']);
  await expect(page.getByRole('button', { name: 'Reorder Shed' })).toBeFocused();
  await expect
    .poll(() => serverOrder(page, 'projects', headers, workspaceId))
    .toEqual(['Shed', 'Kitchen', 'Garden']);

  const workspaces = page.getByRole('list', { name: 'Workspace order' });
  await expect(workspaces.getByRole('listitem')).toHaveText([/^Personal/, 'Studio']);
  await page.getByRole('button', { name: 'Reorder Studio' }).focus();
  await page.keyboard.press('ArrowUp');
  await expect(workspaces.getByRole('listitem')).toHaveText(['Studio', /^Personal/]);
  await expect.poll(() => serverOrder(page, 'workspaces', headers)).toEqual(['Studio', 'Personal']);
});

test('deleting a workspace asks for its name, then leaves for the next one or a new start', async ({
  page,
  isMobile,
}) => {
  const { headers, workspaceId } = await setUp(page);
  const studio = await addWorkspace(page, headers, 'Studio', 'b0');
  await addProject(page, headers, studio, 'Lighting', 'a0');
  await openWorkspaceSettings(page, isMobile);

  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete Personal?' });
  await expect(dialog).toContainText('3 projects');
  await dialog.getByRole('button', { name: 'Keep workspace' }).click();
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click();
  const confirm = dialog.getByRole('button', { name: 'Delete workspace', exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Type “Personal” to confirm').fill('Personal');
  await confirm.click();
  // The next workspace opens at its board, and Back does not return to the one deleted.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lighting');
  expect(new URL(page.url()).pathname).toMatch(new RegExp(`^/w/${studio}/p/`));
  await expect.poll(() => serverOrder(page, 'workspaces', headers)).toEqual(['Studio']);
  // Everything in it went with it.
  await expect
    .poll(async () =>
      (await shapeRows(page.request, 'projects', headers)).filter(
        (row) => row.workspace_id === workspaceId,
      ),
    )
    .toEqual([]);

  // The last workspace leaves for the prompt to create one.
  await openWorkspaceSettings(page, isMobile);
  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click();
  const last = page.getByRole('dialog', { name: 'Delete Studio?' });
  await last.getByLabel('Type “Studio” to confirm').fill('Studio');
  await last.getByLabel('Type “Studio” to confirm').press('Enter');
  await expect(page.getByRole('heading', { name: 'Create a workspace' })).toBeVisible();
  await expect.poll(() => serverOrder(page, 'workspaces', headers)).toEqual([]);
  // The device keeps its synced copy until Electric's move-out for it arrives.
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { workspacesCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          const rows: unknown[] =
            await workspacesCollection.config.persistence.adapter.scanRows('workspaces');
          return rows.length;
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Create a workspace' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});
