import { randomUUID } from 'node:crypto';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, createAccount, shapeRows, signUp, waitForQueuedWrites } from './helpers';
import { taggedTask, tagProject } from './tag-helpers';

test('the reminder shape streams only the signed-in account’s schedule @api', async ({
  request,
}) => {
  const owner = await createAccount(request);
  const other = await createAccount(request);
  const project = await tagProject(request, owner);
  const task = await taggedTask(request, owner, project.id);
  const path = `/api/reminders/${task.id}`;
  const reminder = {
    kind: 'time',
    startsAt: '2090-05-01T09:00',
    timeZone: null,
    recurrence: null,
    snoozedUntil: null,
  };
  expect((await request.put(path, { headers: owner.headers, data: reminder })).ok()).toBeTruthy();
  const read = () => shapeRows(request, 'reminders', owner.headers);
  await expect.poll(read).toEqual([
    {
      task_id: task.id,
      workspace_id: project.workspaceId,
      user_id: owner.user.id,
      kind: 'time',
      starts_at: reminder.startsAt,
      next_at: reminder.startsAt,
      time_zone: null,
      recurrence: null,
      snoozed_until: null,
      last_fired_at: null,
    },
  ]);
  expect(await shapeRows(request, 'reminders', other.headers)).toEqual([]);
  expect((await request.delete(path, { headers: owner.headers })).ok()).toBeTruthy();
  await expect.poll(read).toEqual([]);
});

// The web slice (THR-222): a person sets, sees and clears their own reminder on a task.

async function reminderFixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const statuses = STARTER_STATUSES.map((status) => ({
    ...status,
    id: randomUUID(),
    position: 'a0',
    isDefault: true,
  }));
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Reminders',
    key: 'REM',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses,
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    title: 'Call the venue',
    statusId: statuses.find((status) => status.category === 'active')!.id,
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=board`);
  const card = page.getByRole('article', { name: 'REM-1 Call the venue', exact: true });
  await expect(card).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  return { account, workspaceId, projectId, taskId, card };
}

/** The pane's dock on desktop; on a phone, the board drawer's dock (ADR 0009). */
const more = (page: Page) =>
  page
    .getByRole('toolbar', { name: 'Task controls', exact: true })
    .getByRole('button', { name: 'More task actions', exact: true });

/** Tomorrow on the browser's calendar, as reminders write dates. */
const tomorrow = (page: Page) =>
  page.evaluate(() => {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  });

test.describe('reminders in the app', () => {
  test.use({ timezoneId: 'Europe/Berlin' });

  test('sets a reminder from the dock’s More, shows it on the task and its card, and clears it', async ({
    page,
    isMobile,
  }) => {
    const { account, card, taskId } = await reminderFixture(page);
    // The device reports its zone once it knows the server keeps reminders (ADR 0021).
    await expect
      .poll(
        async () =>
          (
            await (
              await page.request.get('/api/reminders/settings', { headers: account.headers })
            ).json()
          ).timeZone,
        { timeout: APP_LOAD_TIMEOUT },
      )
      .toBe('Europe/Berlin');
    await expect(card.locator('[data-reminder-mark]')).toHaveCount(0);
    await card.click();
    const pane = page.getByLabel('Task', { exact: true });
    await expect(pane).toBeVisible();

    await more(page).click();
    await page.getByRole('button', { name: 'Set a reminder', exact: true }).click();
    const form = page.getByRole('form', { name: 'Reminder' });
    await expect(form).toBeVisible();
    await form
      .getByRole('group', { name: 'Day' })
      .getByRole('button', { name: 'Tomorrow' })
      .click();
    await form
      .getByRole('group', { name: 'Time' })
      .getByRole('button', { name: /^Morning/ })
      .click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);

    const day = await tomorrow(page);
    await expect
      .poll(() => shapeRows(page.request, 'reminders', account.headers), {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toEqual([
        expect.objectContaining({
          task_id: taskId,
          starts_at: `${day}T08:00`,
          next_at: `${day}T08:00`,
          // No zone: it follows the person wherever they are.
          time_zone: null,
        }),
      ]);
    const chip = pane.locator('[data-reminder-chip]');
    await expect(chip.getByRole('button', { name: /^Reminder: Tomorrow, 8:00/ })).toBeVisible();
    // More says when it rings too, and opens it to change.
    await more(page).click();
    await page
      .getByRole(isMobile ? 'dialog' : 'region', { name: 'More', exact: true })
      .getByRole('button', { name: /^Reminder: Tomorrow, 8:00/ })
      .click();
    await expect(form).toBeVisible();
    if (!isMobile) await expect(form).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);

    // The time format is the person's choice on this device.
    await page.evaluate(() => localStorage.setItem('throw-clock', JSON.stringify('24h')));
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage')));
    await expect(
      chip.getByRole('button', { name: 'Reminder: Tomorrow, 08:00. Change' }),
    ).toBeVisible();

    await pane.getByRole('button', { name: 'Back to the board', exact: true }).click();
    await expect(card.locator('[data-reminder-mark]')).toHaveAccessibleName(
      'Reminder: Tomorrow, 08:00',
    );

    await card.click();
    await pane.getByRole('button', { name: 'Clear reminder', exact: true }).click();
    await expect(chip).toHaveCount(0);
    await expect
      .poll(() => shapeRows(page.request, 'reminders', account.headers), {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toEqual([]);
    // Undo puts it back as it was.
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(chip).toBeVisible();
    await expect
      .poll(async () => (await shapeRows(page.request, 'reminders', account.headers)).length, {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toBe(1);
  });

  test('a reminder set offline waits in the outbox and reaches the server once it is back', async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The outbox is the same on both layouts; the dock test covers the phone.');
    const { account, card, taskId } = await reminderFixture(page);
    await card.click();
    await page.route('**/api/reminders/**', (route) => route.abort('connectionfailed'));
    await more(page).click();
    await page.getByRole('button', { name: 'Set a reminder', exact: true }).click();
    const form = page.getByRole('form', { name: 'Reminder' });
    await form
      .getByRole('group', { name: 'Day' })
      .getByRole('button', { name: 'Tomorrow' })
      .click();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    // Shown at once, from the device.
    await expect(page.locator('[data-reminder-chip]')).toBeVisible();
    await waitForQueuedWrites(page);
    expect(await shapeRows(page.request, 'reminders', account.headers)).toEqual([]);
    await page.unroute('**/api/reminders/**');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => shapeRows(page.request, 'reminders', account.headers), {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toEqual([expect.objectContaining({ task_id: taskId })]);
  });

  test('Settings keep the snooze length, quick times and time format', async ({ page }) => {
    const account = await signUp(page);
    await page.goto('/settings/notifications');
    // The development server has no service worker, so this browser cannot subscribe.
    await expect(
      page.getByText('This browser cannot receive notifications from Throw.'),
    ).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(page.getByRole('switch', { name: 'Reminder notifications' })).toHaveCount(0);

    await page.getByRole('button', { name: '15 min', exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await (
              await page.request.get('/api/reminders/settings', { headers: account.headers })
            ).json()
          ).snoozeMinutes,
        { timeout: APP_LOAD_TIMEOUT },
      )
      .toBe(15);

    const morning = page.getByRole('button', { name: /^Morning time: / });
    await morning.click();
    const dial = page.locator(`[id="${await morning.getAttribute('aria-controls')}"]`);
    await dial.locator('[data-hour="7"]').click();
    await dial.locator('[data-minute="30"]').click();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await (
              await page.request.get('/api/reminders/settings', { headers: account.headers })
            ).json()
          ).times.morning,
        { timeout: APP_LOAD_TIMEOUT },
      )
      .toBe('07:30');

    await page.goto('/settings/general');
    await page.getByRole('button', { name: '24 hour', exact: true }).click();
    await expect(page.getByRole('button', { name: '24 hour', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.goto('/settings/notifications');
    await expect(page.getByRole('button', { name: 'Morning time: 07:30' })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
  });
});
