import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { mentionLink } from '../packages/shared/src/mentions';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { webhooksResponseSchema } from '../packages/shared/src/webhooks';
import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, signUp } from './helpers';
import { expectSigned, startReceiver } from './webhook-helpers';

/** A UUIDv7, which MCP's settings writes take as their operation id. */
function operationId() {
  const time = Date.now().toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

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
    await form.getByLabel('Agent', { exact: true }).selectOption({ label: '@Reviewer' });
    await expect(form.getByRole('group', { name: 'Sends' })).toContainText(
      'Mentions and replies anywhere it can reach',
    );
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

test('one webhook wakes an orchestrator for its project and its mentions anywhere, made from its agent (THR-252)', async ({
  page,
}) => {
  const account = await signUp(page);
  const request = page.request;
  const { workspaces } = webhooksResponseSchema.parse(
    await (await request.get('/api/webhooks', { headers: account.headers })).json(),
  );
  const workspaceId = workspaces[0]!.id;
  const made = await request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Orchestrator thread', workspaceId, agent: { name: 'Orchestrator' } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const { metadata, agents } = createMcpTokenResponseSchema.parse(await made.json());
  const agentId = agents!.find(({ tokenIds }) => tokenIds.includes(metadata.id))!.id;
  /** A project with one task in it. */
  async function board(name: string, key: string) {
    const projectId = randomUUID();
    const statuses = STARTER_STATUSES.map((status, i) => ({
      ...status,
      id: randomUUID(),
      position: `a${i}`,
      isDefault: true,
    }));
    const created = await request.post('/api/projects', {
      headers: account.headers,
      data: {
        id: projectId,
        workspaceId,
        name,
        key,
        color: 'teal',
        icon: null,
        position: `a${key}`,
        statuses,
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const taskId = randomUUID();
    const task = await request.post('/api/tasks', {
      headers: account.headers,
      data: {
        id: taskId,
        projectId,
        title: `${name} work`,
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId: null,
      },
    });
    expect(task.status(), await task.text()).toBe(201);
    return { projectId, taskId };
  }
  const site = await board('Site', 'SITE');
  const docs = await board('Docs', 'DOCS');
  const mentionIn = async (taskId: string) => {
    const id = randomUUID();
    const response = await request.post('/api/comments', {
      headers: account.headers,
      data: {
        id,
        taskId,
        body: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Over to ', styles: {} },
              mentionLink({ kind: 'agent', id: agentId, name: 'Orchestrator' }),
            ],
          },
        ],
      },
    });
    expect(response.status(), await response.text()).toBe(201);
    return id;
  };

  const receiver = await startReceiver();
  try {
    await page.goto(`/w/${workspaceId}/agents`);
    const card = page.getByRole('region', { name: 'Orchestrator' });
    await expect(card.getByText('No webhooks')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await card.getByRole('button', { name: 'Add a webhook for Orchestrator' }).click();
    const form = page.getByRole('dialog', { name: 'Create webhook' });
    await form.getByLabel('Name').fill('Wake the orchestrator');
    await form.getByLabel('Receiver URL').fill(receiver.url());
    await expect(form.getByRole('group', { name: 'Agent' })).toContainText('@Orchestrator');
    await form.getByLabel('Project').selectOption({ label: 'Site (SITE)' });
    await expect(form.getByRole('combobox', { name: 'Sends' })).toHaveValue('project_and_mentions');
    await form.getByRole('button', { name: 'Create webhook' }).click();
    const reveal = page.getByRole('dialog', { name: 'Copy your signing secret' });
    const secret = await reveal.getByRole('textbox', { name: 'Signing secret' }).inputValue();
    await reveal.getByRole('button', { name: 'Done' }).click();
    await expect(card.getByText('Wake the orchestrator')).toBeVisible();
    await expect(
      card.getByText(
        'Site · Every change, and when @Orchestrator is mentioned or replied to anywhere · No deliveries yet',
      ),
    ).toBeVisible();

    // A change in its project, a mention elsewhere and a mention in its project: one each.
    const renamed = await request.patch(`/api/tasks/${site.taskId}`, {
      headers: account.headers,
      data: {
        changeId: randomUUID(),
        changes: { title: { before: 'Site work', after: 'Site work, planned' } },
      },
    });
    expect(renamed.status(), await renamed.text()).toBe(200);
    const changed = await receiver.next(({ payload }) => payload.event === 'task.updated');
    expectSigned(changed, secret);
    expect(changed.payload).toMatchObject({ projectId: site.projectId, taskId: site.taskId });
    const elsewhere = await mentionIn(docs.taskId);
    await receiver.next(({ payload }) => payload.comment?.id === elsewhere);
    const inside = await mentionIn(site.taskId);
    await receiver.next(({ payload }) => payload.comment?.id === inside);
    // A change in the other project wakes nothing; nor is the mention in Site sent twice.
    const other = await request.patch(`/api/tasks/${docs.taskId}`, {
      headers: account.headers,
      data: {
        changeId: randomUUID(),
        changes: { title: { before: 'Docs work', after: 'Docs work, later' } },
      },
    });
    expect(other.status(), await other.text()).toBe(200);
    const last = await mentionIn(docs.taskId);
    await receiver.next(({ payload }) => payload.comment?.id === last);
    expect(receiver.received.map(({ payload }) => [payload.event, payload.projectId])).toEqual([
      ['task.updated', site.projectId],
      ['comment.created', docs.projectId],
      ['comment.created', site.projectId],
      ['comment.created', docs.projectId],
    ]);
  } finally {
    await receiver.close();
  }
});

test('a webhook narrowed to some kinds of change and statuses sends only those (THR-165)', async ({
  page,
  isMobile,
}) => {
  const account = await signUp(page);
  const request = page.request;
  const { workspaces } = webhooksResponseSchema.parse(
    await (await request.get('/api/webhooks', { headers: account.headers })).json(),
  );
  const workspaceId = workspaces[0]!.id;
  const lanes = [
    ['Ideas', 'backlog'],
    ['Next', 'active'],
    ['Implementation', 'active'],
    ['Review', 'active'],
    ['Done', 'done'],
    ['Cancelled', 'cancelled'],
  ] as const;
  const seen = new Set<string>();
  const statuses = lanes.map(([name, category], index) => {
    const isDefault = !seen.has(category);
    seen.add(category);
    return { id: randomUUID(), name, category, position: `a${index}`, isDefault };
  });
  const lane = (name: string) => statuses.find((status) => status.name === name)!.id;
  const projectId = randomUUID();
  const made = await request.post('/api/projects', {
    headers: account.headers,
    data: {
      id: projectId,
      workspaceId,
      name: 'Lanes',
      key: 'LANE',
      color: 'teal',
      icon: null,
      position: 'a0',
      statuses,
    },
  });
  expect(made.status(), await made.text()).toBe(201);
  const taskId = randomUUID();
  const created = await request.post('/api/tasks', {
    headers: account.headers,
    data: {
      id: taskId,
      projectId,
      title: 'Wire it up',
      description: null,
      descriptionVersion: null,
      position: 'a0',
      parentId: null,
      statusId: lane('Implementation'),
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  async function update(changes: Record<string, { before: unknown; after: unknown }>) {
    const response = await request.patch(`/api/tasks/${taskId}`, {
      headers: account.headers,
      data: { changeId: randomUUID(), changes },
    });
    expect(response.status(), await response.text()).toBe(200);
  }

  const receiver = await startReceiver();
  try {
    await page.goto('/settings/general');
    if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
    await page.getByRole('link', { name: 'Webhooks' }).click({ timeout: APP_LOAD_TIMEOUT });
    await page.getByRole('button', { name: 'Create webhook', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Create webhook' });
    await form.getByLabel('Name').fill('Orchestrator lanes');
    await form.getByLabel('Receiver URL').fill(receiver.url());
    await expect(form.getByRole('combobox', { name: 'Status changes' })).toHaveCount(0);
    await form.getByLabel('Project').selectOption({ label: 'Lanes (LANE)' });

    // Every kind but edits, with moves limited to those into or out of Next.
    await form.getByRole('combobox', { name: 'Changes', exact: true }).selectOption('some');
    const kinds = form.getByRole('group', { name: 'Changes', exact: true });
    await kinds.locator('label', { hasText: 'Edits' }).click();
    await expect(kinds.getByRole('checkbox', { name: 'Edits' })).not.toBeChecked();
    await form.getByRole('combobox', { name: 'Status changes' }).selectOption('some');
    await expect(form.getByText('Choose at least one status.')).toBeVisible();
    await expect(form.getByRole('button', { name: 'Create webhook' })).toBeDisabled();
    await form
      .getByRole('group', { name: 'Status changes' })
      .locator('label', { hasText: 'Next' })
      .click();
    await form.getByRole('button', { name: 'Create webhook' }).click();
    await page
      .getByRole('dialog', { name: 'Copy your signing secret' })
      .getByRole('button', { name: 'Done' })
      .click();
    await expect(
      page.getByText(
        'Personal · Lanes · New tasks, moves, GitHub links, deleted tasks, comments, project setup · Moves to or from Next · No deliveries yet',
      ),
    ).toBeVisible();

    // Between lanes it does not follow, and an edit: nothing. Into Next: one notice.
    await update({ statusId: { before: lane('Implementation'), after: lane('Review') } });
    await update({ title: { before: 'Wire it up', after: 'Wire it all up' } });
    await update({ statusId: { before: lane('Review'), after: lane('Next') } });
    const moved = await receiver.next(({ payload }) => payload.event === 'task.updated');
    expect(moved.payload).toMatchObject({
      taskKey: 'LANE-1',
      statusTo: { name: 'Next' },
      changedFields: expect.not.arrayContaining(['title']),
    });
    expect(receiver.received).toHaveLength(1);

    // The form reads the filters back.
    await page.getByRole('button', { name: 'Edit Orchestrator lanes' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit webhook' });
    await expect(edit.getByRole('combobox', { name: 'Status changes' })).toHaveValue('some');
    await expect(
      edit.getByRole('group', { name: 'Status changes' }).getByRole('checkbox', { name: 'Next' }),
    ).toBeChecked();
    await edit.getByRole('button', { name: 'Done' }).click();
  } finally {
    await receiver.close();
  }
});

test('what an agent changes over MCP shows in Settings and can be undone there (THR-332)', async ({
  page,
  isMobile,
}) => {
  const account = await signUp(page);
  const post = async (path: string, data: object) => {
    const response = await page.request.post(path, { headers: account.headers, data });
    expect(response.status(), await response.text()).toBe(201);
    return response.json();
  };
  const { workspaces } = webhooksResponseSchema.parse(
    await (await page.request.get('/api/webhooks', { headers: account.headers })).json(),
  );
  const workspaceId = workspaces[0]!.id;
  const { token } = createMcpTokenResponseSchema.parse(
    await post('/api/mcp-tokens', {
      workspaceId,
      name: 'Harness',
      agent: { name: 'Orchestrator' },
    }),
  );
  await post('/api/webhooks', {
    workspaceId,
    name: 'Wake-up',
    url: 'https://hooks.example.com/s3cret',
  });

  const client = await connectMcp(token, 'Harness');
  try {
    const listed = await client.callTool({ name: 'list_webhooks', arguments: {} });
    expect(JSON.stringify(listed)).not.toContain('s3cret');
    const { items } = z
      .object({ items: z.array(z.object({ id: z.string(), host: z.string() })) })
      .parse(listed.structuredContent);
    expect(items).toMatchObject([{ host: 'hooks.example.com' }]);
    const tuned = await client.callTool({
      name: 'update_webhook',
      arguments: {
        operationId: operationId(),
        webhookId: items[0]!.id,
        changes: {
          changeTypes: { before: null, after: ['created', 'comments'] },
          enabled: { before: true, after: false },
        },
      },
    });
    expect(tuned.structuredContent).toMatchObject({ outcome: 'applied' });
    const renamed = await client.callTool({
      name: 'update_agent',
      arguments: {
        operationId: operationId(),
        changes: {
          name: { before: 'Orchestrator', after: 'Conductor' },
          color: { before: null, after: 'teal' },
        },
      },
    });
    expect(renamed.structuredContent).toMatchObject({ outcome: 'applied' });
  } finally {
    await client.close();
  }

  await page.goto('/settings/general');
  if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
  await page.getByRole('link', { name: 'Webhooks' }).click({ timeout: APP_LOAD_TIMEOUT });
  const toggle = page.getByRole('switch', { name: 'Deliver to Wake-up' });
  await expect(toggle).not.toBeChecked();
  await page
    .getByRole('button', { name: /^Conductor changed deliveries, kinds of change · / })
    .click();
  await expect(page.getByText(/Every kind of change.*New tasks, Comments/)).toBeVisible();
  await page.getByRole('button', { name: /^Undo Conductor’s change/ }).click();
  await expect(toggle).toBeChecked();
  // The record stays, with nothing left to undo.
  await expect(page.getByRole('button', { name: /^Undo Conductor/ })).toHaveCount(0);
  await expect(page.getByText(/^Personal · All projects · No deliveries yet$/)).toBeVisible();

  await page.goto(`/w/${workspaceId}/agents`);
  const card = page.getByRole('region', { name: 'Conductor' });
  await card
    .getByRole('button', { name: /^Conductor changed name, color · / })
    .click({ timeout: APP_LOAD_TIMEOUT });
  await card.getByRole('button', { name: /^Undo Conductor/ }).click();
  await expect(page.getByRole('region', { name: 'Orchestrator' })).toBeVisible();
});
