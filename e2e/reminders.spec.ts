import { expect, test } from '@playwright/test';
import { createAccount, shapeRows } from './helpers';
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
