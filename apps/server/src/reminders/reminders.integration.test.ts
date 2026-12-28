import { createECDH, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  backupFileName,
  DEFAULT_REMINDER_TIMES,
  reminderAlarmsSchema,
  STARTER_STATUSES,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const base = process.env.THROW_TEST_POSTGRES;
const startsAt = '2090-05-01T09:00';
const schedule = { kind: 'time', startsAt, timeZone: null, recurrence: null, snoozedUntil: null };
type Account = { id: string; token: string };

describe.skipIf(!base)('personal task reminders against Postgres', () => {
  const database = `throw_reminders_${randomUUID().replaceAll('-', '')}`;
  const projectId = randomUUID();
  let databaseUrl: string;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let member: Account;
  let workspaceId: string;
  let taskId: string;
  let fireDueReminders: typeof import('./scheduler').fireDueReminders;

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

  async function json(path: string, method = 'GET', body?: unknown, as = owner) {
    const response = await request(path, method, body, as);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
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

  async function task(parentId: string | null = null) {
    const id = randomUUID();
    const response = await request('tasks', 'POST', {
      id,
      projectId,
      title: 'Call the dentist',
      parentId,
      position: 'a0',
      description: null,
      descriptionVersion: null,
    });
    expect(response.status).toBe(201);
    return id;
  }
  const path = () => `reminders/${taskId}`;
  /** The transaction that last wrote the reminder. */
  const writer = async () => {
    const [stored] = await sql`SELECT xmin::text FROM reminders WHERE task_id=${taskId}`;
    return Number(stored!.xmin);
  };
  const row = async (id = taskId) => {
    const [stored] = await sql`SELECT * FROM reminders WHERE user_id=${owner.id} AND task_id=${id}`;
    if (!stored) return;
    return {
      next_at: stored.next_at,
      fire_at: stored.fire_at && new Date(stored.fire_at),
      last_fired_at: stored.last_fired_at && new Date(stored.last_fired_at),
    };
  };
  const join = () =>
    sql`INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (${workspaceId},${member.id},'member')`;
  const leave = () =>
    sql`DELETE FROM workspace_members WHERE workspace_id=${workspaceId} AND user_id=${member.id}`;

  beforeAll(async () => {
    control = postgres(base!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(base!);
    url.pathname = database;
    databaseUrl = url.href;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    ({ fireDueReminders } = await import('./scheduler'));
    owner = await account('Owner');
    member = await account('Member');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id=${owner.id}`
    )[0]!.workspace_id;
    const response = await request('projects', 'POST', {
      id: projectId,
      workspaceId,
      key: 'R',
      name: 'Reminders',
      icon: null,
      color: 'teal',
      position: 'a0',
      statuses: STARTER_STATUSES.map((status) => ({
        ...status,
        id: randomUUID(),
        position: 'a0',
        isDefault: true,
      })),
    });
    expect(response.status).toBe(201);
  }, 60_000);
  beforeEach(async () => {
    taskId = await task();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await sql`TRUNCATE reminders, reminder_settings, push_subscriptions`;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('isolates two members on one task and removes the schedule when membership ends', async () => {
    expect((await request(path(), 'PUT', schedule, member)).status).toBe(404);
    expect((await request(path(), 'DELETE', undefined, member)).status).toBe(404);
    await join();
    const saved = await Promise.all([json(path(), 'PUT', schedule), json(path(), 'PUT', schedule)]);
    const made = saved.map(
      (answer) => z.object({ txid: z.number().nullable() }).parse(answer).txid,
    );
    const appliedTxid = made.find((txid) => txid !== null);
    expect(saved).toEqual(
      expect.arrayContaining([{ txid: appliedTxid }, { txid: null, appliedTxid }]),
    );
    await json(path(), 'PUT', { ...schedule, startsAt: '2091-01-02T12:00' }, member);
    expect(await json('reminders/alarms')).toMatchObject({ alarms: [{ times: [startsAt] }] });
    expect(await json('reminders/alarms', 'GET', undefined, member)).toMatchObject({
      alarms: [{ times: ['2091-01-02T12:00'] }],
    });
    await leave();
    expect(await sql`SELECT user_id FROM reminders WHERE task_id=${taskId}`).toMatchObject([
      { user_id: owner.id },
    ]);
    expect(await json(path(), 'DELETE')).toEqual({ txid: expect.any(Number) });
    expect(await json(path(), 'DELETE')).toEqual({ txid: null });
  });

  it('applies only the personal notification snooze and leaves spent or removed reminders alone', async () => {
    await json(path(), 'PUT', schedule);
    const until = Date.now() + 30 * 60_000;
    const snooze = (deadline = until, as = owner) =>
      json(`${path()}/snooze`, 'PUT', { until: deadline }, as);
    expect(await snooze(until, member)).toEqual({ txid: null });
    expect(await snooze()).toEqual({ txid: expect.any(Number) });
    expect(await snooze()).toEqual({ txid: null });
    expect(await snooze(Date.now() - 1000)).toEqual({ txid: null });
    expect(await snooze(until - 60_000)).toEqual({ txid: null });
    expect(await row()).toMatchObject({ next_at: startsAt, fire_at: new Date(until) });
    await json(path(), 'DELETE');
    expect(await snooze()).toEqual({ txid: null });
    expect(await row()).toBeUndefined();
  });

  it('preserves first reports and partial settings and reschedules only floating wall times', async () => {
    expect(await json('reminders/settings')).toEqual({
      timeZone: null,
      times: DEFAULT_REMINDER_TIMES,
      snoozeMinutes: 30,
    });
    await json(path(), 'PUT', schedule);
    const fixed = await task();
    await json(`reminders/${fixed}`, 'PUT', { ...schedule, timeZone: 'UTC' });
    const firstReports = await Promise.all(
      ['Europe/London', 'Asia/Tokyo'].map((timeZone) =>
        json('reminders/time-zone', 'PUT', { timeZone, changed: false }),
      ),
    );
    expect(firstReports[0]).toEqual(firstReports[1]);
    const times = { ...DEFAULT_REMINDER_TIMES, morning: '07:15' };
    await json('reminders/settings', 'PUT', { times, timeZone: 'UTC' });
    await json('reminders/settings', 'PUT', { snoozeMinutes: 60, timeZone: 'UTC' });
    expect(await json('reminders/settings')).toEqual({
      ...z.object({ timeZone: z.string() }).parse(firstReports[0]),
      times,
      snoozeMinutes: 60,
    });
    await json('reminders/time-zone', 'PUT', { timeZone: 'America/New_York', changed: true });
    expect((await row())!.fire_at.toISOString()).toBe('2090-05-01T13:00:00.000Z');
    expect((await row(fixed))!.fire_at.toISOString()).toBe('2090-05-01T09:00:00.000Z');
    expect(
      (await request('reminders/time-zone', 'PUT', { timeZone: 'Atlantis', changed: true })).status,
    ).toBe(400);
  });

  it.each(['task', 'parent', 'project'])(
    'holds a due reminder in %s trash, then rings once on restore',
    async (kind) => {
      const parentId = taskId;
      taskId = await task(parentId);
      const recurring = { ...schedule, recurrence: { frequency: 'daily', interval: 1 } };
      await json(path(), 'PUT', recurring);
      const table = kind === 'project' ? 'projects' : 'tasks';
      const id = kind === 'task' ? taskId : kind === 'project' ? projectId : parentId;
      const now = new Date('2090-05-02T08:59:59Z');
      await sql`UPDATE ${sql(table)} SET deleted_at=now() WHERE id=${id}`;
      expect(await json('reminders/alarms')).toEqual({ alarms: [] });
      await fireDueReminders(now);
      expect(await row()).toMatchObject({ next_at: startsAt, last_fired_at: null });
      await sql`UPDATE ${sql(table)} SET deleted_at=NULL WHERE id=${id}`;
      const { alarms } = reminderAlarmsSchema.parse(await json('reminders/alarms'));
      expect(alarms[0]).toMatchObject({ taskId, title: 'Call the dentist', timeZone: null });
      expect(alarms[0]!.times).toHaveLength(16);
      await Promise.all([fireDueReminders(now), fireDueReminders(now)]);
      expect(await row()).toMatchObject({ next_at: '2090-05-02T09:00', last_fired_at: now });
      expect(await json(path(), 'PUT', recurring)).toEqual({
        txid: null,
        appliedTxid: await writer(),
      });
      expect((await row())!.next_at).toBe('2090-05-02T09:00');
    },
  );

  it.each(['task', 'parent', 'project'])(
    'skips a claim while a %s trash write is uncommitted',
    async (kind) => {
      const parentId = taskId;
      taskId = await task(parentId);
      await json(path(), 'PUT', schedule);
      const table = kind === 'project' ? 'projects' : 'tasks';
      const id = kind === 'project' ? projectId : kind === 'parent' ? parentId : taskId;
      try {
        await sql.begin(async (tx) => {
          await tx`UPDATE ${sql(table)} SET deleted_at=now() WHERE id=${id}`;
          await fireDueReminders(new Date('2090-05-01T09:00:00Z'));
          expect(await row()).toMatchObject({ next_at: startsAt, last_fired_at: null });
        });
      } finally {
        await sql`UPDATE ${sql(table)} SET deleted_at=NULL WHERE id=${id}`;
      }
    },
  );

  // `db/walNudge.ts` checks after each transaction that Electric gets the last changes. A stop can come
  // before the check after the last write, and nothing else makes one on a quiet server that starts.
  it('looks in a transaction, also when nothing is due', async () => {
    const begin = vi.spyOn(sql, 'begin');
    await fireDueReminders(new Date());
    expect(begin).toHaveBeenCalledOnce();
    begin.mockRestore();
  });

  it('drains an in-flight push before a live restore and admits no new claim meanwhile', async () => {
    const push = await import('../push');
    const operations = await import('../backups/operations');
    const { runRestore } = await import('../backups/service');
    const { BackupError } = await import('../backups/errors');
    const restore = vi
      .spyOn(operations, 'restoreBackup')
      .mockRejectedValue(new BackupError('test restore'));
    let finishDelivery!: (sent: number) => void;
    const delivered = new Promise<number>((resolve) => {
      finishDelivery = resolve;
    });
    const notify = vi.spyOn(push, 'notifyUser').mockReturnValue(delivered);
    const now = new Date('2090-05-01T09:00:00Z');
    try {
      await json(path(), 'PUT', schedule);
      const dispatch = fireDueReminders(now);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
      taskId = await task();
      await json(path(), 'PUT', schedule);
      const restoring = runRestore(backupFileName('manual', now), null);
      await fireDueReminders(now);
      expect(restore).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ next_at: startsAt, last_fired_at: null });
      finishDelivery(1);
      await Promise.all([dispatch, restoring]);
      expect(restore).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      finishDelivery(1);
      notify.mockRestore();
      restore.mockRestore();
    }
  });

  it('replaying a spent snooze keeps the pending occurrence and the last ring', async () => {
    const snooze = new Date(Date.now() + 300_000);
    const body = { ...schedule, snoozedUntil: snooze.toISOString() };
    await json(path(), 'PUT', body);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(snooze);
    await fireDueReminders(snooze);
    expect(await json(path(), 'PUT', body)).toEqual({ txid: null });
    expect(await row()).toMatchObject({
      next_at: startsAt,
      last_fired_at: snooze,
      fire_at: new Date(`${startsAt}:00Z`),
    });
  });

  it('keeps the last ring through a snooze, and forgets it when the schedule changes', async () => {
    await json(path(), 'PUT', schedule);
    const rang = new Date('2090-05-01T09:00:00Z');
    await fireDueReminders(rang);
    expect(await row()).toMatchObject({ last_fired_at: rang });
    const snoozedUntil = new Date('2090-05-01T09:30:00Z').toISOString();
    await json(path(), 'PUT', { ...schedule, snoozedUntil });
    expect(await row()).toMatchObject({ last_fired_at: rang });
    await json(path(), 'PUT', { ...schedule, startsAt: '2090-05-03T09:00' });
    expect(await row()).toMatchObject({ next_at: '2090-05-03T09:00', last_fired_at: null });
  });

  it('silently spends a ring more than a day late and purges the reminder with its task', async () => {
    await json(path(), 'PUT', schedule);
    await fireDueReminders(new Date('2090-05-02T09:00:01Z'));
    expect(await row()).toMatchObject({ next_at: null, fire_at: null, last_fired_at: null });
    expect(await json('reminders/alarms')).toEqual({ alarms: [] });
    await sql`DELETE FROM tasks WHERE id=${taskId}`;
    expect(await row()).toBeUndefined();
  });

  it('commits before push, honors per-account unsubscribe, and drops gone endpoints', async () => {
    const key = await json('push/key');
    expect(key).toEqual({ publicKey: expect.any(String) });
    expect(await json('push/key')).toEqual(key);
    const endpoint = 'https://web.push.apple.com/abc';
    const receiver = createECDH('prime256v1');
    receiver.generateKeys();
    const keys = {
      p256dh: receiver.getPublicKey().toString('base64url'),
      auth: Buffer.alloc(16).toString('base64url'),
    };
    for (const who of [owner, member, owner])
      await json('push/subscriptions', 'POST', { endpoint, keys }, who);
    expect(
      (await request('push/subscriptions', 'POST', { endpoint: 'https://localhost/push', keys }))
        .status,
    ).toBe(400);
    const invalidKey = { ...keys, p256dh: `B${'A'.repeat(86)}` };
    expect(
      (await request('push/subscriptions', 'POST', { endpoint, keys: invalidKey })).status,
    ).toBe(400);
    await json('push/subscriptions', 'DELETE', { endpoint }, member);
    expect(await sql`SELECT user_id FROM push_subscriptions`).toMatchObject([
      { user_id: owner.id },
    ]);
    const now = new Date('2090-05-01T09:00:00Z');
    await json(path(), 'PUT', schedule);
    const atSend: unknown[] = [];
    const fetch = vi.fn(async () => {
      atSend.push(await row());
      return new Response(null, { status: 410 });
    });
    vi.stubGlobal('fetch', fetch);
    await Promise.all([fireDueReminders(now), fireDueReminders(now)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(atSend).toMatchObject([{ fire_at: null, next_at: null, last_fired_at: now }]);
    expect(await sql`SELECT endpoint FROM push_subscriptions`).toHaveLength(0);
  });

  it('restores schedules, quick times and push identity while excluding sessions', async () => {
    const { dumpDatabase, restoreDatabase } = await import('../backups/postgres');
    await json(path(), 'PUT', schedule);
    await json('reminders/settings', 'PUT', { snoozeMinutes: 15, timeZone: 'UTC' });
    const { publicKey } = z.object({ publicKey: z.string() }).parse(await json('push/key'));
    const endpoint = 'https://fcm.googleapis.com/test';
    await json('push/subscriptions', 'POST', {
      endpoint,
      keys: { p256dh: publicKey, auth: Buffer.alloc(16).toString('base64url') },
    });
    const archiveDir = await mkdtemp(joinPath(tmpdir(), 'throw-reminder-backup-'));
    const restoredName = `${database}_copy`;
    const restoredUrl = new URL(databaseUrl);
    restoredUrl.pathname = restoredName;
    const restored = postgres(restoredUrl.href);
    try {
      await control`CREATE DATABASE ${control(restoredName)}`;
      const file = joinPath(archiveDir, 'database.dump');
      await dumpDatabase(databaseUrl, file);
      await restoreDatabase(restoredUrl.href, file, { workDir: archiveDir, migrationsFolder });
      expect(await restored`SELECT starts_at FROM reminders WHERE task_id=${taskId}`).toMatchObject(
        [{ starts_at: startsAt }],
      );
      expect(
        await restored`SELECT snooze_minutes FROM reminder_settings WHERE user_id=${owner.id}`,
      ).toMatchObject([{ snooze_minutes: 15 }]);
      expect(await restored`SELECT public_key,private_key FROM push_keys`).toEqual(
        await sql`SELECT public_key,private_key FROM push_keys`,
      );
      expect(await restored`SELECT user_id,endpoint FROM push_subscriptions`).toMatchObject([
        { user_id: owner.id, endpoint },
      ]);
      expect(await restored`SELECT id FROM session`).toHaveLength(0);
    } finally {
      await restored.end();
      await control`DROP DATABASE IF EXISTS ${control(restoredName)}`;
      await rm(archiveDir, { recursive: true, force: true });
    }
  }, 30_000);
});
