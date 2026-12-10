import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { z } from 'zod';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { mentionLink } from '../packages/shared/src/mentions';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { webhooksResponseSchema } from '../packages/shared/src/webhooks';
import { APP_LOAD_TIMEOUT, connectMcp, signUp } from './helpers';
import { expectSigned, startReceiver } from './webhook-helpers';

test('create, test, turn off and delete a webhook in Settings', async ({ page, isMobile }) => {
  await signUp(page);
  const receiver = await startReceiver();
  try {
    await page.goto('/settings/general');
    if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
    await page.getByRole('link', { name: 'Webhooks' }).click({ timeout: APP_LOAD_TIMEOUT });
    await expect(page).toHaveURL(/\/settings\/webhooks$/);
    await expect(page.getByText('No webhooks')).toBeVisible();
    await page.getByRole('button', { name: 'Create webhook', exact: true }).click();

    const form = page.getByRole('dialog', { name: 'Create webhook' });
    await expect(form.getByLabel('Name')).toBeFocused();
    await form.getByLabel('Name').fill('Agent wake-up');
    await form.getByLabel('Receiver URL').fill('https://10.0.0.1/hook');
    await expect(form.getByRole('option', { name: 'All projects' })).toBeAttached();
    await expect(form.getByRole('switch', { name: 'Ignore agent writes' })).toBeChecked();
    await form.getByRole('button', { name: 'Create webhook' }).click();
    await expect(form.getByRole('alert')).toHaveText(
      'This server does not send webhooks to private addresses',
    );
    await form.getByLabel('Receiver URL').fill(receiver.url());
    await form.getByRole('button', { name: 'Create webhook' }).click();

    const reveal = page.getByRole('dialog', { name: 'Copy your signing secret' });
    const field = reveal.getByRole('textbox', { name: 'Signing secret' });
    await expect(field).toHaveValue(/^throw_whsec_[\w-]{43}$/);
    await expect(field).toBeFocused();
    const secret = await field.inputValue();
    await reveal.getByRole('button', { name: 'Done' }).click();
    await expect(reveal).toBeHidden();
    await expect(page.getByText('Agent wake-up', { exact: true })).toBeVisible();
    await expect(page.getByText('Personal · All projects · No deliveries yet')).toBeVisible();

    await page.getByRole('button', { name: 'Edit Agent wake-up' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit webhook' });
    await edit.getByRole('button', { name: 'Send test' }).click();
    await expect(edit.getByRole('status')).toHaveText('Test delivered (HTTP 204)');
    expectSigned(await receiver.next(({ payload }) => payload.event === 'webhook.test'), secret);
    await edit.getByRole('button', { name: 'Done' }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByText(/Personal · All projects · Delivered/)).toBeVisible();

    await page.getByRole('button', { name: 'Edit Agent wake-up' }).click();
    const quiet = page.getByRole('dialog', { name: 'Edit webhook' });
    await expect(quiet.getByLabel('Quiet window')).toHaveValue('0');
    await quiet.getByLabel('Quiet window').selectOption({ label: 'Wait 1 minute' });
    await expect(
      quiet.getByText(/Waits until nothing this webhook follows has changed for this long/),
    ).toBeVisible();
    await quiet.getByRole('button', { name: 'Save' }).click();
    await expect(quiet).toBeHidden();
    await expect(
      page.getByText(/Personal · All projects · 1 minute quiet window · Delivered/),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText(/Personal · All projects · 1 minute quiet window · Delivered/),
    ).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

    const toggle = page.getByRole('switch', { name: 'Deliver to Agent wake-up' });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByText('Personal · All projects · Off')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('switch', { name: 'Deliver to Agent wake-up' })).not.toBeChecked({
      timeout: APP_LOAD_TIMEOUT,
    });

    await page.getByRole('button', { name: 'Edit Agent wake-up' }).click();
    await page
      .getByRole('dialog', { name: 'Edit webhook' })
      .getByRole('button', { name: 'Delete' })
      .click();
    await page
      .getByRole('dialog', { name: 'Delete webhook' })
      .getByRole('button', { name: 'Delete webhook' })
      .click();
    await expect(page.getByText('No webhooks')).toBeVisible();
    await page.reload();
    await expect(page.getByText('No webhooks')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  } finally {
    await receiver.close();
  }
});

test('a webhook that wakes an agent only when it is @mentioned, read back with mentionedOnly', async ({
  page,
  isMobile,
}) => {
  const account = await signUp(page);
  const request = page.request;
  const { workspaces } = webhooksResponseSchema.parse(
    await (await request.get('/api/webhooks', { headers: account.headers })).json(),
  );
  const workspaceId = workspaces[0]!.id;
  // Settings is open, with its webhook list loaded, before the agent exists: the Webhooks page
  // must still offer it once the agent is made elsewhere.
  await page.goto('/settings/general');
  if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
  const webhooksLink = page.getByRole('link', { name: 'Webhooks' });
  await expect(webhooksLink).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const made = await request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Reviewer laptop', workspaceId, agent: { name: 'Reviewer' } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const { token, metadata, agents } = createMcpTokenResponseSchema.parse(await made.json());
  const agentId = agents!.find(({ tokenIds }) => tokenIds.includes(metadata.id))!.id;
  const statuses = STARTER_STATUSES.map((status) => ({
    ...status,
    id: randomUUID(),
    position: 'a0',
    isDefault: true,
  }));
  const projectId = randomUUID();
  expect(
    (
      await request.post('/api/projects', {
        headers: account.headers,
        data: {
          id: projectId,
          workspaceId,
          name: 'Ideas',
          key: 'IDEA',
          color: 'teal',
          icon: null,
          position: 'a0',
          statuses,
        },
      })
    ).status(),
  ).toBe(201);
  const taskId = randomUUID();
  expect(
    (
      await request.post('/api/tasks', {
        headers: account.headers,
        data: {
          id: taskId,
          projectId,
          title: 'Someday',
          description: null,
          descriptionVersion: null,
          position: 'a0',
          parentId: null,
          // Still an idea: a backlog task.
          statusId: statuses.find(({ category }) => category === 'backlog')!.id,
        },
      })
    ).status(),
  ).toBe(201);
  const comment = async (content: unknown[]) => {
    const id = randomUUID();
    const response = await request.post('/api/comments', {
      headers: account.headers,
      data: { id, taskId, body: [{ type: 'paragraph', content }] },
    });
    expect(response.status(), await response.text()).toBe(201);
    return id;
  };

  const receiver = await startReceiver();
  const client = await connectMcp(token, 'Throw mention test');
  try {
    const start = await client.callTool({ name: 'list_changes', arguments: {} });
    const { cursor } = z.object({ cursor: z.string() }).parse(start.structuredContent);

    await webhooksLink.click();
    await page.getByRole('button', { name: 'Create webhook', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Create webhook' });
    await form.getByLabel('Name').fill('Wake the reviewer');
    await form.getByLabel('Receiver URL').fill(receiver.url());
    await form
      .getByLabel('Sends')
      .selectOption({ label: 'When @Reviewer is mentioned or replied to' });
    await expect(form.getByText(/newly mentions @Reviewer/)).toBeVisible();
    await form.getByRole('button', { name: 'Create webhook' }).click();
    const reveal = page.getByRole('dialog', { name: 'Copy your signing secret' });
    const secret = await reveal.getByRole('textbox', { name: 'Signing secret' }).inputValue();
    await reveal.getByRole('button', { name: 'Done' }).click();
    await expect(
      page.getByText(
        'Personal · All projects · When @Reviewer is mentioned or replied to · No deliveries yet',
      ),
    ).toBeVisible();

    await comment([{ type: 'text', text: 'Nothing to see', styles: {} }]);
    const asked = await comment([
      { type: 'text', text: 'Could you look? ', styles: {} },
      mentionLink({ kind: 'agent', id: agentId, name: 'Reviewer' }),
    ]);
    const woken = await receiver.next(({ payload }) => payload.event === 'comment.created');
    expectSigned(woken, secret);
    expect(woken.payload).toMatchObject({
      taskId,
      taskKey: 'IDEA-1',
      comment: { id: asked, mentions: [{ kind: 'agent', id: agentId, name: 'Reviewer' }] },
    });
    // The comment before it mentioned no one and was never sent.
    expect(receiver.received).toHaveLength(1);

    const read = await client.callTool({
      name: 'list_changes',
      arguments: { since: cursor, mentionedOnly: true },
    });
    expect(read.isError).not.toBe(true);
    const { changes, hasMore } = z
      .object({
        changes: z.array(
          z.object({
            entity: z.object({ id: z.string() }),
            comment: z.object({ mentionsYou: z.boolean() }),
          }),
        ),
        hasMore: z.boolean(),
      })
      .parse(read.structuredContent);
    expect(changes.map(({ entity, comment }) => [entity.id, comment.mentionsYou])).toEqual([
      [asked, true],
    ]);
    expect(hasMore).toBe(false);
  } finally {
    await client.close();
    await receiver.close();
  }
});
