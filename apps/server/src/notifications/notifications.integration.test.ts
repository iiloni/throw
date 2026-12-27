import { randomUUID } from 'node:crypto';
import {
  type ActivityPush,
  API_PROTOCOL_HEADER,
  type CommentBody,
  DEFAULT_NOTIFICATION_SETTINGS,
  markNotificationsReadResponseSchema,
  mentionLink,
  notificationSettingsResponseSchema,
  STARTER_STATUSES,
  taskNotificationSchema,
} from '@throw/shared';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';
import { taskNotifications } from '../db/schema';

const base = process.env.THROW_TEST_POSTGRES;
type Account = { id: string; token: string };

describe.skipIf(!base)('activity notifications against Postgres', () => {
  const database = `throw_notifications_${randomUUID().replaceAll('-', '')}`;
  const projectId = randomUUID();
  const statuses = STARTER_STATUSES.map((status) => ({
    ...status,
    id: randomUUID(),
    position: 'a0',
    isDefault: true,
  }));
  const backlog = statuses[0]!.id;
  const done = statuses[2]!.id;
  const future = '2999-01-01T00:00:00.000Z';
  const agentId = randomUUID();
  const tokenId = randomUUID();
  let db: typeof import('../db/client').db;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let member: Account;
  let workspaceId: string;

  function request(path: string, method = 'GET', body?: unknown, as = owner) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${as?.token ?? ''}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function account(name: string) {
    const response = await request('auth/sign-up/email', 'POST', {
      email: `${randomUUID()}@example.com`,
      name,
      password: 'password123',
    });
    expect(response.status).toBe(200);
    return {
      id: z.object({ user: z.object({ id: z.string() }) }).parse(await response.json()).user.id,
      token: response.headers.get('set-auth-token')!,
    };
  }

  beforeAll(async () => {
    control = postgres(base!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(base!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    const client = await import('../db/client');
    db = client.db;
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    owner = await account('Owner');
    member = await account('Member');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    await sql`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (${workspaceId}, ${member.id}, 'member')`;
    await sql`INSERT INTO agents (id, workspace_id, user_id, name) VALUES (${agentId}, ${workspaceId}, ${owner.id}, 'Reviewer')`;
    await project(projectId, 'ACT');
  }, 60_000);
  afterEach(async () => {
    await sql`TRUNCATE task_notifications, task_comment_reads, notification_settings, notification_muted_projects`;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  async function project(id: string, key: string) {
    const response = await request('projects', 'POST', {
      id,
      workspaceId,
      key,
      name: key,
      icon: null,
      color: 'teal',
      position: 'a0',
      statuses: id === projectId ? statuses : statuses.map((s) => ({ ...s, id: randomUUID() })),
    });
    expect(response.status, await response.clone().text()).toBe(201);
  }

  async function task(project = projectId, parentId: string | null = null, as = owner) {
    const id = randomUUID();
    const response = await request(
      'tasks',
      'POST',
      {
        id,
        projectId: project,
        title: 'Discuss',
        parentId,
        position: 'a0',
        description: null,
        descriptionVersion: null,
      },
      as,
    );
    expect(response.status, await response.clone().text()).toBe(201);
    return id;
  }

  async function notification(taskId: string, as = owner) {
    const [row] = await db
      .select()
      .from(taskNotifications)
      .where(and(eq(taskNotifications.userId, as.id), eq(taskNotifications.taskId, taskId)));
    return (
      row &&
      taskNotificationSchema.parse({
        ...row,
        readAt: row.readAt?.toISOString() ?? null,
        lastEventAt: row.lastEventAt.toISOString(),
      })
    );
  }

  function agent() {
    return { userId: owner.id, workspaceId, viaTokenName: 'Shared', viaAgentId: agentId, tokenId };
  }

  const plain = [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }];
  const mention = () => [
    { type: 'paragraph', content: [mentionLink({ kind: 'person', id: owner.id, name: 'Owner' })] },
  ];
  async function comment(
    taskId: string,
    as = member,
    body: CommentBody = plain,
    replyToId?: string,
  ) {
    const data = { id: randomUUID(), taskId, body, replyToId };
    const response = await request('comments', 'POST', data, as);
    expect(response.status, await response.clone().text()).toBe(201);
    return data;
  }

  async function mark(body: unknown, as = owner) {
    const response = await request('notifications/read', 'POST', body, as);
    expect(response.status, await response.clone().text()).toBe(200);
    return markNotificationsReadResponseSchema.parse(await response.json()).txid;
  }

  async function settings(patch?: unknown, as = owner) {
    const response = await request('notifications/settings', patch ? 'PATCH' : 'GET', patch, as);
    expect(response.status, await response.clone().text()).toBe(200);
    return notificationSettingsResponseSchema.parse(await response.json());
  }

  async function seen(taskId: string) {
    const [row] =
      await sql`SELECT read_at FROM task_comment_reads WHERE user_id = ${owner.id} AND task_id = ${taskId}`;
    return row ? new Date(row.read_at as string).toISOString() : undefined;
  }

  it('folds a mention, reply and comment once, skips replay and resets only after read', async () => {
    const id = await task();
    const question = await comment(id, owner);
    expect(await notification(id)).toBeUndefined();
    const answer = await comment(id, member, mention(), question.id);
    expect((await request('comments', 'POST', answer, member)).status).toBe(200);
    expect(await notification(id)).toMatchObject({
      eventCount: 1,
      readAt: null,
      latestKind: 'mention',
      kinds: ['mention', 'reply', 'comment'],
      hasMention: true,
      latestActor: { kind: 'user', id: member.id, name: 'Member' },
      latestSummary: {
        commentId: answer.id,
        title: 'Discuss',
        taskKey: expect.stringMatching(/^ACT-/),
      },
    });
    await Promise.all([comment(id), comment(id), comment(id)]);
    const folded = (await notification(id))!;
    expect(folded).toMatchObject({ eventCount: 4, latestKind: 'comment', hasMention: true });
    expect(folded.kinds.sort()).toEqual(['comment', 'mention', 'reply']);
    const reads = [{ taskId: id, readAt: folded.lastEventAt }];
    expect(await mark(reads)).toEqual(expect.any(Number));
    expect(await seen(id)).toBeUndefined();
    await comment(id);
    expect(await mark(reads)).toBeNull();
    const again = (await notification(id))!;
    expect(again).toMatchObject({
      eventCount: 1,
      kinds: ['comment'],
      hasMention: false,
      readAt: folded.lastEventAt,
    });
    expect(again.lastEventAt > again.readAt!).toBe(true);
    await comment(id);
    expect((await notification(id))?.eventCount).toBe(2);
  });

  it('only newly added member mentions count on edits, including the user link spelling', async () => {
    const id = await task();
    await settings({ comments: false });
    const original = await comment(id);
    expect(await notification(id)).toBeUndefined();
    const body = [
      { content: [{ type: 'link', href: `throw-mention:user:${owner.id}`, content: '@Owner' }] },
    ];
    for (const edit of [body, [...body, ...plain], mention(), plain]) {
      expect(
        (await request(`comments/${original.id}`, 'PATCH', { body: edit }, member)).status,
      ).toBe(200);
    }
    expect((await request(`comments/${original.id}`, 'DELETE', undefined, member)).status).toBe(
      200,
    );
    expect(await notification(id)).toMatchObject({ eventCount: 1, kinds: ['mention'] });
    const question = await comment(id, owner);
    await comment(id, member, plain, question.id);
    expect(await notification(id)).toMatchObject({ eventCount: 2, latestKind: 'reply' });
  });

  it('suppresses direct writes but an MCP agent notifies its own account and other members', async () => {
    const { createComment } = await import('../lib/commentWrites');
    const { updateTask } = await import('../lib/taskWrites');
    const parent = await task();
    const child = await task(projectId, parent);
    expect(await notification(child, member)).toBeUndefined();
    const message = { id: randomUUID(), taskId: child, body: plain };
    await createComment(agent(), message);
    for (const as of [owner, member])
      expect(await notification(child, as)).toMatchObject({
        eventCount: 1,
        latestActor: { kind: 'agent', agentId, name: 'Reviewer' },
      });
    await comment(child, member, plain, message.id);
    expect((await notification(child))?.latestKind).toBe('comment');
    const change = {
      changeId: randomUUID(),
      changes: { statusId: { before: backlog, after: done } },
    };
    await updateTask(agent(), child, change);
    await updateTask(agent(), child, change);
    expect(await notification(child)).toMatchObject({
      eventCount: 3,
      latestKind: 'status',
      latestSummary: { status: { category: 'done', name: 'Done' } },
    });
    expect(await notification(parent)).toMatchObject({
      eventCount: 1,
      latestKind: 'status',
      latestActor: { kind: 'agent' },
    });
  });

  it('ignores reorders, refused moves and emoji reactions', async () => {
    const id = await task();
    const { id: commentId } = await comment(id, owner);
    for (const changes of [
      { position: { after: 'a1', statusId: backlog, priority: 3, parentId: null } },
      { statusId: { before: statuses[1]!.id, after: done } },
    ])
      expect(
        (await request(`tasks/${id}`, 'PATCH', { changeId: randomUUID(), changes }, member)).status,
      ).toBe(200);
    expect(
      (
        await request(
          'comment-reactions',
          'POST',
          { id: randomUUID(), commentId, emoji: '👍' },
          member,
        )
      ).status,
    ).toBe(201);
    expect(await notification(id)).toBeUndefined();
  });

  it('notifies for a GitHub status rule and its parent completion, never the link alone', async () => {
    const { handleItem } = await import('../github/linkEvents');
    const parent = await task();
    const child = await task(projectId, parent);
    const [row] = await sql`SELECT number FROM tasks WHERE id = ${child}`;
    await sql`INSERT INTO project_github_settings (project_id, issue_closed_status_id) VALUES (${projectId}, ${done})`;
    const connection = { id: randomUUID(), workspaceId, projectId, repository: 'test/repo' };
    for (const state of ['open', 'closed']) {
      const issue = {
        number: 1,
        title: `ACT-${row!.number}`,
        state,
        updated_at: new Date().toISOString(),
      };
      const result = await db.transaction((tx) =>
        handleItem(tx, {
          connection,
          event: 'issues',
          deliveryId: randomUUID(),
          payload: { action: state === 'open' ? 'opened' : 'closed', issue },
        }),
      );
      expect(result.status).toBe('ok');
      for (const id of [child, parent]) {
        if (state === 'open') expect(await notification(id)).toBeUndefined();
        else
          expect(await notification(id)).toMatchObject({
            eventCount: 1,
            kinds: ['status'],
            latestActor: { kind: 'github' },
          });
      }
    }
  });

  it('honors settings per recipient and mutes only the selected project', async () => {
    expect(await settings()).toEqual({ ...DEFAULT_NOTIFICATION_SETTINGS, mutedProjectIds: [] });
    expect((await request('notifications/settings', 'PATCH', { pushMode: 'always' })).status).toBe(
      400,
    );
    await settings({
      newTasks: true,
      comments: false,
      mentionsAndReplies: false,
      statusChanges: false,
    });
    expect(await settings({ pushMode: 'mentions' })).toMatchObject({
      pushMode: 'mentions',
      newTasks: true,
      comments: false,
    });
    const id = await task(projectId, null, member);
    expect(await notification(id)).toMatchObject({ latestKind: 'created' });
    const question = await comment(id, owner);
    await comment(id, member, mention(), question.id);
    const changes = { statusId: { before: backlog, after: done } };
    expect(
      (await request(`tasks/${id}`, 'PATCH', { changeId: randomUUID(), changes }, member)).status,
    ).toBe(200);
    expect(await notification(id)).toMatchObject({ kinds: ['created'], eventCount: 1 });
    await settings({ comments: true });
    const path = `notifications/muted-projects/${projectId}`;
    for (const method of ['PUT', 'PUT']) expect((await request(path, method)).status).toBe(200);
    expect((await settings()).mutedProjectIds).toEqual([projectId]);
    expect((await settings(undefined, member)).mutedProjectIds).toEqual([]);
    await comment(id);
    expect((await notification(id))?.eventCount).toBe(1);
    const other = randomUUID();
    await project(other, 'OTH');
    const another = await task(other);
    await comment(another);
    expect((await notification(another))?.latestKind).toBe('comment');
    expect((await request(path, 'DELETE')).status).toBe(200);
    await comment(id);
    expect((await notification(id))?.eventCount).toBe(2);
  });

  it('ignores trashed tasks, their subtasks and trashed projects', async () => {
    const other = randomUUID();
    await project(other, 'BIN');
    const id = await task(other);
    const parent = await task();
    const child = await task(projectId, parent);
    await sql`UPDATE tasks SET deleted_at = now() WHERE id = ${parent}`;
    await sql`UPDATE projects SET deleted_at = now() WHERE id = ${other}`;
    for (const taskId of [id, parent, child]) {
      await comment(taskId, member, mention());
      expect(await notification(taskId)).toBeUndefined();
    }
  });

  it('clamps future reads, handles duplicate IDs and never rewinds coupled comment reads', async () => {
    const id = await task();
    await comment(id);
    await settings({ markCommentsReadOnNotificationRead: true });
    const earlier = '2025-01-01T00:00:00.000Z';
    const later = '2025-01-02T00:00:00.000Z';
    expect(
      await mark([
        { taskId: id.toUpperCase(), readAt: later },
        { taskId: id, readAt: earlier },
      ]),
    ).toEqual(expect.any(Number));
    expect((await notification(id))?.readAt).toBe(later);
    expect(await seen(id)).toBe(later);
    expect(await mark([{ taskId: id, readAt: earlier }])).toBeNull();
    const advanced = '2025-02-01T00:00:00.000Z';
    await request('comment-reads', 'POST', { reads: [{ taskId: id, readAt: advanced }] });
    await mark([{ taskId: id, readAt: '2025-01-03T00:00:00.000Z' }]);
    expect(await seen(id)).toBe(advanced);
    expect(await mark([{ taskId: id, readAt: future }], member)).toBeNull();
    expect(await mark([{ taskId: randomUUID(), readAt: future }])).toBeNull();
    await mark([{ taskId: id, readAt: future }]);
    const clamped = (await notification(id))!.readAt!;
    expect(clamped <= new Date().toISOString()).toBe(true);
    expect(await seen(id)).toBe(clamped);
    await comment(id);
    expect((await notification(id))!.lastEventAt > clamped).toBe(true);
  });

  it('catches up only through the cutoff in the chosen scope and leaves other readers alone', async () => {
    const other = randomUUID();
    await project(other, 'BUL');
    const first = await task();
    const second = await task(other);
    const third = await task();
    for (const id of [first, second, third]) await comment(id);
    await comment(first, owner);
    await settings({ markCommentsReadOnNotificationRead: true });
    const through = { workspaceId, projectId, before: '2025-01-01T00:00:00.000Z' };
    await sql`UPDATE task_notifications SET last_event_at = ${through.before} WHERE task_id IN (${first}, ${second})`;
    expect(await mark(through)).toEqual(expect.any(Number));
    expect(await mark(through)).toBeNull();
    expect((await notification(first))?.readAt).toBe(through.before);
    expect(await seen(first)).toBe(through.before);
    expect((await notification(first, member))?.readAt).toBeNull();
    expect((await notification(second))?.readAt).toBeNull();
    expect((await notification(third))?.readAt).toBeNull();
    await comment(first);
    expect(await mark(through)).toBeNull();
    expect(await mark({ workspaceId, before: future })).toEqual(expect.any(Number));
    expect(await mark({ workspaceId, before: future })).toBeNull();
    for (const id of [first, second, third]) {
      const row = (await notification(id))!;
      expect(row.readAt).toBe(row.lastEventAt);
      expect(await seen(id)).toBe(row.lastEventAt);
    }
  });

  it('cascades purges and membership removal and refuses inaccessible scopes', async () => {
    const other = randomUUID();
    await project(other, 'DEL');
    const removed = await task();
    const deletedProjectTask = await task(other);
    const kept = await task();
    for (const id of [removed, deletedProjectTask, kept]) await comment(id, owner);
    const mute = (id: string, method: string) =>
      request(`notifications/muted-projects/${id}`, method, undefined, member);
    for (const id of [other, projectId]) expect((await mute(id, 'PUT')).status).toBe(200);
    await sql`DELETE FROM tasks WHERE id = ${removed}`;
    await sql`DELETE FROM projects WHERE id = ${other}`;
    for (const id of [removed, deletedProjectTask])
      expect(await notification(id, member)).toBeUndefined();
    expect((await settings(undefined, member)).mutedProjectIds).toEqual([projectId]);
    expect(await notification(kept, member)).toBeDefined();
    await sql`DELETE FROM workspace_members WHERE user_id = ${member.id} AND workspace_id = ${workspaceId}`;
    try {
      expect(await notification(kept, member)).toBeUndefined();
      expect(await mark([{ taskId: kept, readAt: future }], member)).toBeNull();
      expect(
        (await request('notifications/read', 'POST', { workspaceId, before: future }, member))
          .status,
      ).toBe(404);
      for (const method of ['PUT', 'DELETE'])
        expect((await mute(projectId, method)).status).toBe(404);
    } finally {
      await sql`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (${workspaceId}, ${member.id}, 'member')`;
    }
    expect((await settings(undefined, member)).mutedProjectIds).toEqual([]);
  });

  it('pushes committed activity by each reader’s push mode and never a rolled-back write', async () => {
    const { startActivityPush } = await import('./push');
    const { notifyTask } = await import('./write');
    const { updateTask } = await import('../lib/taskWrites');
    const sent: { userId: string; message: ActivityPush }[] = [];
    const pusher = startActivityPush({
      gatherMs: 10,
      send: async (userId, message) => {
        sent.push({ userId, message });
      },
    });
    await pusher.ready;
    // Every write below has committed when it returns; its pushes follow within the gather.
    // Waits for the pushes expected, then a while longer for any that should not come.
    const pushed = async (expected = 0) => {
      await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(expected), {
        timeout: 5000,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      return sent.splice(0);
    };
    const move = (after: string, before: string, as = member) =>
      request(
        `tasks/${id}`,
        'PATCH',
        { changeId: randomUUID(), changes: { statusId: { before, after } } },
        as,
      );
    const id = await task();
    try {
      // Off, the default: notifications still fold, but nothing rings.
      await comment(id, member, mention());
      expect(await notification(id)).toMatchObject({ latestKind: 'mention' });
      expect(await pushed()).toEqual([]);

      await settings({ pushMode: 'mentions' });
      await comment(id);
      expect((await move(done, backlog)).status).toBe(200);
      expect(await pushed()).toEqual([]);
      const question = await comment(id, owner);
      const answer = await comment(id, member, plain, question.id);
      expect(await pushed(1)).toEqual([
        {
          userId: owner.id,
          message: {
            type: 'activity',
            taskId: id,
            userId: owner.id,
            workspaceId,
            projectId,
            taskKey: expect.stringMatching(/^ACT-\d+$/),
            title: expect.stringMatching(/^ACT-\d+ · Discuss$/),
            body: 'Member replied to you',
            notificationKind: 'reply',
            commentId: answer.id,
            tag: `throw-activity:${owner.id}:${id}`,
          },
        },
      ]);

      await settings({ pushMode: 'all', statusChanges: true });
      await updateTask(agent(), id, {
        changeId: randomUUID(),
        changes: { statusId: { before: done, after: backlog } },
      });
      expect(await pushed(1)).toEqual([
        {
          userId: owner.id,
          message: expect.objectContaining({
            notificationKind: 'status',
            body: 'Reviewer moved it to Backlog',
          }),
        },
      ]);
      // The reader's own direct writes, a trigger turned off and a muted project stay silent.
      await comment(id, owner);
      await settings({ comments: false });
      await comment(id);
      await settings({ comments: true });
      expect((await request(`notifications/muted-projects/${projectId}`, 'PUT')).status).toBe(200);
      await comment(id, member, mention());
      expect(await pushed()).toEqual([]);
      expect((await request(`notifications/muted-projects/${projectId}`, 'DELETE')).status).toBe(
        200,
      );

      // A name past Postgres's NOTIFY limit is cut short, and never fails the write.
      await sql`UPDATE "user" SET name = ${'M'.repeat(10_000)} WHERE id = ${member.id}`;
      try {
        await comment(id, member, mention());
        const [long] = await pushed(1);
        expect(long?.message.body).toMatch(/^M{79}… mentioned you$/);
      } finally {
        await sql`UPDATE "user" SET name = 'Member' WHERE id = ${member.id}`;
      }

      const status = { id: done, name: 'Done', category: 'done' as const };
      await expect(
        db.transaction(async (tx) => {
          await notifyTask(tx, { kind: 'github' }, id, { kind: 'status', status });
          throw new Error('Rolled back');
        }),
      ).rejects.toThrow('Rolled back');
      expect(await pushed()).toEqual([]);
      await db.transaction((tx) =>
        notifyTask(tx, { kind: 'github' }, id, { kind: 'status', status }),
      );
      expect(await pushed(1)).toEqual([
        {
          userId: owner.id,
          message: expect.objectContaining({ body: 'GitHub moved it to Done' }),
        },
      ]);
    } finally {
      await pusher.stop();
    }

    // Stopping sends what committed writes already handed over, rather than dropping it.
    const held: string[] = [];
    const stopping = startActivityPush({
      gatherMs: 60_000,
      send: async (_userId, message) => {
        held.push(message.body);
      },
    });
    await stopping.ready;
    await settings({ pushMode: 'all' });
    await comment(id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(held).toEqual([]);
    await stopping.stop();
    expect(held).toEqual(['Member commented']);

    // Nor the one of a write that was answered only just before.
    const last: string[] = [];
    const late = startActivityPush({
      gatherMs: 60_000,
      send: async (_userId, message) => {
        last.push(message.body);
      },
    });
    await late.ready;
    await comment(id);
    await late.stop();
    expect(last).toEqual(['Member commented']);
  });

  it('prunes only rows read over 30 days ago, preserving never-read and reawakened rows', async () => {
    const { pruneNotifications } = await import('./prune');
    const expired = await task();
    const recent = await task();
    const never = await task();
    const again = await task();
    for (const id of [expired, recent, never, again]) await comment(id);
    await sql`UPDATE task_notifications SET last_event_at = now() - interval '90 days'`;
    await sql`UPDATE task_notifications SET read_at = now() - interval '31 days' WHERE task_id IN (${expired},${again})`;
    await sql`UPDATE task_notifications SET last_event_at = now() - interval '30 days' WHERE task_id = ${again}`;
    await sql`UPDATE task_notifications SET read_at = now() - interval '29 days' WHERE task_id = ${recent}`;
    await pruneNotifications();
    expect(await notification(expired)).toBeUndefined();
    for (const id of [recent, never, again]) expect(await notification(id)).toBeDefined();
  });
});
