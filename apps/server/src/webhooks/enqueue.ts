import {
  type ActivityChange,
  type StatusCategory,
  WEBHOOK_SOURCES,
  type WebhookAgentTrigger,
  type WebhookChangeType,
  type WebhookEvent,
  type WebhookPayload,
  type WebhookSource,
} from '@throw/shared';
import { and, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Transaction } from '../db/client';
import {
  agentProjectScopes,
  agents,
  projects,
  tasks,
  webhookDeliveries,
  webhookQuietModes,
  webhooks,
  workspaceMembers,
} from '../db/schema';
import { memberWorkspaces } from '../lib/workspaces';
import type { WriteActor } from '../lib/writeActor';
import {
  type ChangeView,
  changeTypesOf,
  inStatuses,
  statusIdsOf,
  type TaskStatuses,
  viewOf,
} from './filters';
import {
  coalesceKeyOf,
  type Folded,
  type FoldOutcome,
  fieldValues,
  foldStructure,
  foldTask,
  type WebhookFold,
} from './fold';

type EventActor = WriteActor | { integration: 'github'; tokenId?: never; viaAgentId?: never };
export const WEBHOOK_CHANNEL = 'throw_webhooks';

export type WebhookChange = {
  event: WebhookEvent;
  workspaceId: string;
  projectId: string | null;
  /** Supplied when the project may already be gone, as in a purge. Looked up otherwise. */
  projectKey?: string | null;
  entityType: WebhookPayload['entityType'];
  kind: string;
  taskId?: string;
  taskNumber?: number;
  changedFields?: string[];
  statusTo?: { id: string; name: string; category: StatusCategory } | null;
  /**
   * The activity items a task change applied, with their values before and after. A quiet
   * window compares them to tell a net change from one that was undone.
   */
  values?: readonly ActivityChange[];
  /** A comment event's details, read only when a webhook follows the change. */
  comment?: () => Promise<NonNullable<WebhookPayload['comment']>>;
  /**
   * The agents a comment newly `@mentions`: all of a new comment's, and those an edit added.
   * Webhooks that follow an agent's mentions (THR-216) are sent only these.
   */
  mentionedAgentIds?: readonly string[];
  /**
   * The agent who wrote the comment a new comment replies to (THR-251), which its webhooks
   * that follow mentions are sent as though it were mentioned. Never set for edits.
   */
  repliedAgentId?: string | null;
  /**
   * The task's status, supplied when the task may already be gone, as in a purge. Read from the
   * task otherwise, for a webhook's status filter (THR-165).
   */
  taskStatusId?: string | null;
};

export function buildPayload(
  deliveryId: string,
  change: WebhookChange,
  actor: EventActor,
  projectKey: string | null,
  occurredAt: Date,
): WebhookPayload {
  const {
    taskNumber,
    projectKey: _key,
    comment: _comment,
    mentionedAgentIds: _mentioned,
    repliedAgentId: _replied,
    ...rest
  } = change;
  return {
    deliveryId,
    event: rest.event,
    workspaceId: rest.workspaceId,
    projectId: rest.projectId,
    projectKey,
    entityType: rest.entityType,
    kind: rest.kind,
    ...(rest.taskId === undefined
      ? {}
      : {
          taskId: rest.taskId,
          taskKey:
            projectKey !== null && taskNumber !== undefined ? `${projectKey}-${taskNumber}` : null,
        }),
    actor:
      'integration' in actor
        ? { kind: 'token', viaTokenName: 'GitHub', integration: 'github' }
        : actor.tokenId
          ? { kind: 'token', viaTokenName: actor.viaTokenName }
          : { kind: 'user', viaTokenName: null },
    ...(rest.changedFields === undefined ? {} : { changedFields: rest.changedFields }),
    ...(rest.statusTo === undefined ? {} : { statusTo: rest.statusTo }),
    occurredAt: occurredAt.toISOString(),
  };
}

/** Who wrote a change, as source filters (THR-165) tell writers apart. */
export function sourceOf(actor: EventActor): WebhookSource {
  if ('integration' in actor) return 'github';
  return actor.tokenId ? 'token' : 'user';
}

/** The writer a delivery queued before `sources` names in its payload. */
function payloadSource(payload: WebhookPayload): WebhookSource {
  if (payload.actor.integration === 'github') return 'github';
  return payload.actor.kind === 'token' ? 'token' : 'user';
}

type FollowedChange = Pick<
  WebhookChange,
  'projectId' | 'entityType' | 'kind' | 'mentionedAgentIds' | 'repliedAgentId'
> & {
  /** Every kind of change it contains (`changeTypesOf`). Unknown passes a kind filter. */
  types?: readonly WebhookChangeType[];
  /** Its task's status before and after it. Unknown, or not a task's, passes a status filter. */
  statuses?: TaskStatuses | null;
};

/** What a webhook's filters (THR-165) say of a change: the kinds and statuses it follows. */
function filtered(
  webhook: {
    changeTypes?: readonly WebhookChangeType[] | null;
    statusIds?: readonly string[] | null;
  },
  change: FollowedChange,
) {
  const { changeTypes } = webhook;
  const typed =
    !changeTypes || !change.types || change.types.some((type) => changeTypes.includes(type));
  return typed && inStatuses(webhook.statusIds, change.statuses);
}

/** Whether a change is in a webhook's project, or it has none. */
function inProject(
  webhook: { projectId: string | null; projectTrashed: boolean },
  change: FollowedChange,
) {
  if (webhook.projectId === null) return true;
  // A project in the trash is quiet, apart from the change that put it there.
  const trashingProject = change.entityType === 'project' && change.kind === 'trashed';
  return webhook.projectId === change.projectId && (!webhook.projectTrashed || trashingProject);
}

/**
 * Whether an enabled webhook whose owner can reach the workspace announces a change.
 *
 * Its filters (THR-165) narrow what it follows in its scope: the kinds of change, its project's
 * statuses a task change must touch, and whether GitHub's own writes count.
 * One linked to an agent (`mentionAgentId`, THR-216) speaks for it, so it follows only what the
 * agent could act on: nothing while it is paused or in a project its scope leaves out
 * (`agentReaches`, THR-252), and never the agent's own writes. Within that, `mentions` follows
 * comments that newly mention the agent or are written in reply to its comments (THR-251), in
 * the webhook's project if it has one; `project_and_mentions` follows every change in its
 * project or those comments anywhere, once each. Filters narrow only the project's changes: the
 * agent's mentions and replies always wake it.
 */
export function followsChange(
  webhook: {
    projectId: string | null;
    ignoreTokenWrites: boolean;
    projectTrashed: boolean;
    mentionAgentId?: string | null;
    agentTrigger?: WebhookAgentTrigger;
    agentReaches?: boolean;
    changeTypes?: readonly WebhookChangeType[] | null;
    statusIds?: readonly string[] | null;
    ignoreIntegrationWrites?: boolean;
  },
  change: FollowedChange,
  actor: EventActor,
) {
  if (actor.tokenId && webhook.ignoreTokenWrites) return false;
  if ('integration' in actor && webhook.ignoreIntegrationWrites) return false;
  const projectChange = () => inProject(webhook, change) && filtered(webhook, change);
  const agentId = webhook.mentionAgentId;
  if (!agentId) return projectChange();
  if (!webhook.agentReaches || actor.viaAgentId === agentId) return false;
  const addressed =
    change.entityType === 'comment' &&
    (change.mentionedAgentIds?.includes(agentId) === true || change.repliedAgentId === agentId);
  if (webhook.agentTrigger === 'project_and_mentions') return addressed || projectChange();
  return addressed && inProject(webhook, change);
}

/**
 * A webhook a change is queued for. `paused`: its owner turned quiet mode on (ADR 0015).
 * `changeTypes` and `statusIds`: its filters (THR-165), which narrow what it is told and nets.
 * `completing`: it follows new tasks, not this kind of change, but has the task's creation
 * waiting, which the change completes.
 */
export type Target = {
  id: string;
  quietWindowSeconds: number;
  paused?: boolean;
  changeTypes?: readonly WebhookChangeType[] | null;
  statusIds?: readonly string[] | null;
  completing?: boolean;
};

/**
 * Whether the agent a webhook is linked to could act on a change in the project: it is not
 * paused, and its project scope (THR-215) includes the project. Only read for linked webhooks.
 */
function agentReaches(projectId: string | null) {
  return sql<boolean>`${webhooks.mentionAgentId} IS NOT NULL AND EXISTS (
    SELECT FROM ${agents}
    WHERE ${agents.id} = ${webhooks.mentionAgentId}
      AND NOT ${agents.paused}
      AND (${agents.projectScope} = 'all' OR EXISTS (
        SELECT FROM ${agentProjectScopes}
        WHERE ${agentProjectScopes.agentId} = ${agents.id}
          AND ${agentProjectScopes.projectId} = ${projectId}::uuid)))`;
}

/** Whether the webhook's owner has quiet mode on in its workspace. */
export const ownerPaused = sql<boolean>`EXISTS (
  SELECT FROM ${webhookQuietModes}
  WHERE ${webhookQuietModes.userId} = ${webhooks.userId}
    AND ${webhookQuietModes.workspaceId} = ${webhooks.workspaceId})`;

/** Waits like a quiet window: its window, or quiet mode with none. */
const waits = (target: Target) => target.quietWindowSeconds > 0 || target.paused === true;
type Fold = (
  waiting: { payload: WebhookPayload; fold: WebhookFold | null } | undefined,
  deliveryId: string,
  target: Target,
) => Folded;

const now = sql`clock_timestamp()`;
const afterWindow = (seconds: number) => sql`${now} + make_interval(secs => ${seconds})`;
const waitingRows = (webhookIds: string[], key: string) =>
  and(
    inArray(webhookDeliveries.webhookId, webhookIds),
    eq(webhookDeliveries.coalesceKey, key),
    inArray(webhookDeliveries.status, ['pending', 'held']),
    eq(webhookDeliveries.attempts, 0),
  );

/** Where a folded delivery goes: sent after the window from now, or held. */
function scheduled(target: Target, outcome: Exclude<FoldOutcome, 'drop'>) {
  if (outcome === 'hold') return { status: 'held' as const };
  return { status: 'pending' as const, nextAttemptAt: afterWindow(target.quietWindowSeconds) };
}

/**
 * How a change is queued for the webhooks that follow it. Webhooks with a quiet window are
 * `quiet`: the change restarts the window for everything they have waiting. Of those, task
 * and structure changes fold into a waiting delivery (`folding`); a comment is queued on its
 * own after the window. Webhooks without a window are sent the change at once. Quiet mode
 * folds like a window, so a webhook with none still sends a batch's net effect once it ends.
 */
export function queuePlan(matching: readonly Target[], key: string | null) {
  const quiet = matching.filter(waits);
  const folding = key === null ? [] : quiet;
  const direct = matching
    .filter((target) => !folding.includes(target))
    .map((target) => ({
      target,
      waitSeconds: target.quietWindowSeconds > 0 ? target.quietWindowSeconds : null,
    }));
  return { quiet, folding, direct };
}

/**
 * Serializes quiet-window queueing in a workspace. Every write that folds or pushes back
 * waiting deliveries takes it first, and so does a change to a webhook's window, so they never
 * wait on each other's delivery rows in opposite orders. The worker does not take it: it
 * claims with `SKIP LOCKED`, and the rows it has claimed have left the waiting set.
 */
export function lockQuietWindows(tx: Transaction, workspaceId: string) {
  return tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks/${workspaceId.toLowerCase()}`}, 0))`,
  );
}

/**
 * The webhooks' windows and quiet mode as they are once the lock is held. A change to either
 * commits under the lock, so one read before it may be stale: pushing deliveries back by a
 * window that was just shortened would undo `shortenWaiting`. A write that queues rereads its
 * targets whole instead (`enqueueWebhooks`), as their filters commit under the lock too.
 */
async function currentWindows<T extends Target>(tx: Transaction, targets: T[]): Promise<T[]> {
  const rows = await tx
    .select({
      id: webhooks.id,
      quietWindowSeconds: webhooks.quietWindowSeconds,
      paused: ownerPaused,
    })
    .from(webhooks)
    .where(
      inArray(
        webhooks.id,
        targets.map((target) => target.id),
      ),
    );
  const current = new Map(rows.map((row) => [row.id, row]));
  return targets.map((target) => ({
    ...target,
    quietWindowSeconds: current.get(target.id)?.quietWindowSeconds ?? target.quietWindowSeconds,
    paused: current.get(target.id)?.paused ?? target.paused,
  }));
}

/**
 * A quiet window is the webhook's, not one task's: any change it follows starts the window
 * again for every delivery it has waiting, so nothing is sent while someone is still working
 * on the board. Held deliveries stay held, and retries keep their schedule.
 */
export async function pushBackWaiting(tx: Transaction, targets: readonly Target[]) {
  const byWindow = new Map<number, string[]>();
  for (const target of targets)
    byWindow.set(target.quietWindowSeconds, [
      ...(byWindow.get(target.quietWindowSeconds) ?? []),
      target.id,
    ]);
  for (const [seconds, ids] of byWindow)
    await tx
      .update(webhookDeliveries)
      .set({ nextAttemptAt: afterWindow(seconds) })
      .where(
        and(
          inArray(webhookDeliveries.webhookId, ids),
          eq(webhookDeliveries.status, 'pending'),
          eq(webhookDeliveries.attempts, 0),
        ),
      );
}

/**
 * Folds a change for webhooks with a quiet window into the webhook's waiting delivery for the
 * same task or project, or starts one, due after the window. The partial
 * unique index keeps one waiting delivery per key, so when a concurrent write inserts first
 * this one folds into it on the next round. A delivery the worker has claimed has left the
 * index and is not changed, so the change starts a new one.
 */
async function queueWaiting(
  tx: Transaction,
  targets: Target[],
  key: string,
  source: WebhookSource,
  foldInto: Fold,
) {
  let pending = targets;
  for (let round = 0; pending.length && round < 3; round++) {
    const waiting = await tx
      .select({
        id: webhookDeliveries.id,
        webhookId: webhookDeliveries.webhookId,
        payload: webhookDeliveries.payload,
        fold: webhookDeliveries.fold,
        sources: webhookDeliveries.sources,
      })
      .from(webhookDeliveries)
      .where(
        waitingRows(
          pending.map((target) => target.id),
          key,
        ),
      )
      .for('update');
    const byWebhook = new Map(waiting.map((row) => [row.webhookId, row]));
    for (const target of pending) {
      const row = byWebhook.get(target.id);
      if (!row) continue;
      const { payload, fold, outcome, changeTypes, taskStatusIds } = foldInto(row, row.id, target);
      await (outcome === 'drop'
        ? tx.delete(webhookDeliveries).where(eq(webhookDeliveries.id, row.id))
        : tx
            .update(webhookDeliveries)
            .set({
              event: payload.event,
              payload,
              fold,
              changeTypes,
              taskStatusIds,
              // Every writer folded in, so narrowing by source keeps it while any still counts.
              sources: [...new Set([...(row.sources ?? [payloadSource(row.payload)]), source])],
              ...scheduled(target, outcome),
            })
            .where(eq(webhookDeliveries.id, row.id)));
    }
    const missing = pending.filter((target) => !byWebhook.has(target.id));
    const rows = missing.flatMap((target) => {
      const id = uuidv7();
      const { payload, fold, outcome, changeTypes, taskStatusIds } = foldInto(
        undefined,
        id,
        target,
      );
      if (outcome === 'drop') return [];
      return [
        {
          id,
          webhookId: target.id,
          event: payload.event,
          payload,
          fold,
          changeTypes,
          taskStatusIds,
          sources: [source],
          coalesceKey: key,
          ...scheduled(target, outcome),
        },
      ];
    });
    if (!rows.length) return;
    const inserted = await tx
      .insert(webhookDeliveries)
      .values(rows)
      .onConflictDoNothing()
      .returning({ webhookId: webhookDeliveries.webhookId });
    const done = new Set(inserted.map((row) => row.webhookId));
    pending = missing.filter((target) => !done.has(target.id));
  }
  // Never lose a change to contention: announce it on its own instead, even one that would
  // have been held, since a held row out of the index could never be folded into later.
  const rows = pending.flatMap((target) => {
    const id = uuidv7();
    const { payload, outcome, changeTypes, taskStatusIds } = foldInto(undefined, id, target);
    return outcome === 'drop'
      ? []
      : [
          {
            id,
            webhookId: target.id,
            event: payload.event,
            payload,
            changeTypes,
            taskStatusIds,
            sources: [source],
          },
        ];
  });
  if (rows.length) await tx.insert(webhookDeliveries).values(rows);
}

/**
 * The task's status before and after a change, for status filters (THR-165): none before its
 * creation, and the same both sides unless it moved. Null for what is not a task's.
 */
async function taskStatuses(tx: Transaction, change: WebhookChange): Promise<TaskStatuses | null> {
  if (!change.taskId || (change.entityType !== 'task' && change.entityType !== 'comment'))
    return null;
  let to = change.taskStatusId;
  if (to === undefined) {
    const [task] = await tx
      .select({ statusId: tasks.statusId })
      .from(tasks)
      .where(and(eq(tasks.id, change.taskId), eq(tasks.workspaceId, change.workspaceId)));
    to = task?.statusId ?? null;
  }
  if (change.event === 'task.created') return { from: null, to };
  const moved = change.values?.find((item) => item.field === 'statusId' && item.applied);
  return { from: typeof moved?.previous === 'string' ? moved.previous : to, to };
}

/**
 * Whether a webhook's filters may tell it less than a whole change that completes a task's
 * waiting creation: it follows new tasks, and filters by kind or status.
 */
function mayComplete(target: Pick<Target, 'changeTypes' | 'statusIds'>) {
  const { changeTypes, statusIds } = target;
  return Boolean(changeTypes || statusIds) && (!changeTypes || changeTypes.includes('created'));
}

/**
 * Of filtered webhooks that follow new tasks (`mayComplete`), those with the task's creation
 * still waiting (pending or held). A new task is announced as created with the fields it has
 * once the window ends, and is held while it is blank, so a later change to it, or its purge,
 * belongs to its creation, whatever kinds and statuses the webhook follows.
 */
async function completingCreation<T extends Target>(tx: Transaction, candidates: T[], key: string) {
  if (!candidates.length) return [];
  const rows = await tx
    .select({ webhookId: webhookDeliveries.webhookId })
    .from(webhookDeliveries)
    .where(
      and(
        waitingRows(
          candidates.map((target) => target.id),
          key,
        ),
        eq(webhookDeliveries.event, 'task.created'),
      ),
    );
  const waiting = new Set(rows.map((row) => row.webhookId));
  return candidates.filter((target) => waiting.has(target.id));
}

/** Structure writes record one entry per row. A transaction announces each project once. */
const structureDeliveries = new WeakMap<
  Transaction,
  Map<string, { ids: string[]; fields: string[]; waiting: Target[]; projectKey: string | null }>
>();

/**
 * Queues a delivery for each webhook that follows this change, in the write's transaction:
 * the change and its announcement commit or roll back together. A webhook with a quiet window
 * pushes back everything it has waiting (`pushBackWaiting`), folds task and structure changes
 * into its waiting delivery for the same task or project (`queueWaiting`, `fold.ts`) and
 * queues a comment to wait with them. The worker is woken when the transaction commits.
 */
export async function enqueueWebhooks(tx: Transaction, actor: EventActor, change: WebhookChange) {
  const key = coalesceKeyOf(change);
  const occurredAt = new Date();
  const structureKey = change.event === 'structure.updated' ? (change.projectId ?? '') : null;
  const merged = structureKey === null ? undefined : structureDeliveries.get(tx)?.get(structureKey);
  if (merged) {
    const fields = [...new Set([...merged.fields, ...(change.changedFields ?? [])])];
    if (fields.length !== merged.fields.length) {
      merged.fields = fields;
      if (merged.ids.length)
        await tx
          .update(webhookDeliveries)
          .set({
            payload: sql`jsonb_set(${webhookDeliveries.payload}, '{changedFields}', ${JSON.stringify(fields)}::jsonb)`,
          })
          .where(inArray(webhookDeliveries.id, merged.ids));
      // The transaction's first entry already took the lock and pushed the window back.
      if (merged.waiting.length && key !== null)
        await queueWaiting(tx, merged.waiting, key, sourceOf(actor), (waiting, id) =>
          foldStructure(waiting, buildPayload(id, change, actor, merged.projectKey, occurredAt)),
        );
    }
    return;
  }

  const selectTargets = () =>
    tx
      .select({
        id: webhooks.id,
        projectId: webhooks.projectId,
        ignoreTokenWrites: webhooks.ignoreTokenWrites,
        quietWindowSeconds: webhooks.quietWindowSeconds,
        paused: ownerPaused,
        projectTrashed: sql<boolean>`${projects.deletedAt} IS NOT NULL`,
        mentionAgentId: webhooks.mentionAgentId,
        agentTrigger: webhooks.agentTrigger,
        agentReaches: agentReaches(change.projectId),
        changeTypes: webhooks.changeTypes,
        statusIds: webhooks.statusIds,
        ignoreIntegrationWrites: webhooks.ignoreIntegrationWrites,
      })
      .from(webhooks)
      // The owner must still belong to the workspace.
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, webhooks.workspaceId),
          eq(workspaceMembers.userId, webhooks.userId),
        ),
      )
      .leftJoin(projects, eq(projects.id, webhooks.projectId))
      .where(and(eq(webhooks.workspaceId, change.workspaceId), eq(webhooks.enabled, true)))
      .orderBy(webhooks.id)
      // A webhook deleted before this write commits would break the deliveries' foreign key.
      // Holding its key makes the delete wait for this transaction instead.
      .for('key share', { of: webhooks });
  const targets = await selectTargets();
  const values = change.values && fieldValues(change.values);
  const statuses = targets.length ? await taskStatuses(tx, change) : null;
  const followed = { ...change, types: changeTypesOf(change, values), statuses };
  const completes =
    key !== null && (change.event === 'task.updated' || change.event === 'task.deleted');
  // The webhooks that follow the change, and those whose filters leave it out but have the
  // task's creation waiting, which it completes whole.
  const matchingOf = async (selected: typeof targets): Promise<Target[]> => {
    const candidates = completes
      ? selected.filter(
          (target) =>
            waits(target) &&
            mayComplete(target) &&
            followsChange({ ...target, changeTypes: null, statusIds: null }, followed, actor),
        )
      : [];
    const completing = new Set(
      key === null
        ? []
        : (await completingCreation(tx, candidates, key)).map((target) => target.id),
    );
    return selected.flatMap((target) =>
      completing.has(target.id)
        ? [{ ...target, completing: true }]
        : followsChange(target, followed, actor)
          ? [target]
          : [],
    );
  };
  let matching = await matchingOf(targets);
  if (matching.some(waits)) {
    await lockQuietWindows(tx, change.workspaceId);
    // A webhook's window, quiet mode and filters change under the lock, so what was read before
    // it may be stale: folding by a window just shortened would undo `shortenWaiting`, and a
    // filter just narrowed would queue what `dropUnfollowed` has just dropped.
    matching = await matchingOf(await selectTargets());
  }

  let projectKey = change.projectKey ?? null;
  if (
    matching.length &&
    change.projectKey === undefined &&
    change.projectId !== null &&
    !('integration' in actor)
  ) {
    const [project] = await tx
      .select({ key: projects.key })
      .from(projects)
      .where(
        and(
          eq(projects.id, change.projectId),
          inArray(projects.workspaceId, memberWorkspaces(tx, actor.userId, actor.workspaceId)),
        ),
      );
    projectKey = project?.key ?? null;
  }
  const comment = matching.length && change.comment ? await change.comment() : undefined;
  // A webhook that follows some kinds of change is told only of those (`viewOf`). One that
  // follows the change for another reason, an agent's mention or a creation it completes, is
  // told all of it.
  const viewFor = (target: Target): ChangeView =>
    (!target.completing && viewOf(change, values, target.changeTypes)) ||
    viewOf(change, values, null)!;
  const payloadFor = (id: string, view: ChangeView): WebhookPayload => {
    const {
      changedFields: _fields,
      statusTo: _status,
      ...payload
    } = buildPayload(id, change, actor, projectKey, occurredAt);
    return {
      ...payload,
      kind: view.kind,
      ...(view.changedFields === undefined ? {} : { changedFields: view.changedFields }),
      ...(view.statusTo === undefined ? {} : { statusTo: view.statusTo }),
      ...(comment ? { comment } : {}),
    };
  };
  const { quiet, folding: waiting, direct } = queuePlan(matching, key);
  const taskStatusIds = statusIdsOf(statuses);
  const source = sourceOf(actor);
  // Who a comment is addressed to: the payload's `mentions` also lists those an edit kept.
  const addressedAgentIds =
    change.entityType === 'comment'
      ? [
          ...new Set([
            ...(change.mentionedAgentIds ?? []),
            ...(change.repliedAgentId ? [change.repliedAgentId] : []),
          ]),
        ]
      : null;
  const rows = direct.map(({ target, waitSeconds }) => {
    const id = uuidv7();
    const view = viewFor(target);
    return {
      id,
      webhookId: target.id,
      event: change.event,
      payload: payloadFor(id, view),
      changeTypes: view.types.length ? view.types : null,
      taskStatusIds,
      sources: [source],
      addressedAgentIds,
      ...(waitSeconds === null ? {} : { nextAttemptAt: afterWindow(waitSeconds) }),
    };
  });
  if (structureKey !== null) {
    const byProject = structureDeliveries.get(tx) ?? new Map();
    byProject.set(structureKey, {
      ids: rows.map((row) => row.id),
      fields: change.changedFields ?? [],
      waiting,
      projectKey,
    });
    structureDeliveries.set(tx, byProject);
  }
  if (!matching.length) return;
  if (quiet.length) await pushBackWaiting(tx, quiet);
  if (rows.length) await tx.insert(webhookDeliveries).values(rows);
  if (key !== null && waiting.length)
    await queueWaiting(tx, waiting, key, source, (prior, id, target) => {
      const view = viewFor(target);
      const payload = payloadFor(id, view);
      if (change.event === 'structure.updated') return foldStructure(prior, payload);
      // Its creation was claimed meanwhile: what is left is a change it does not follow.
      if (target.completing && !prior)
        return { payload, fold: null, outcome: 'drop', changeTypes: null, taskStatusIds: null };
      return foldTask(prior, payload, view.values, {
        status: statuses,
        statusIds: target.statusIds,
      });
    });
  // Postgres sends notifications at commit, and folds repeats within a transaction. A delayed
  // delivery wakes the worker too, so it can schedule itself for when the delivery is due.
  await tx.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`);
}

/**
 * A shorter quiet window applies to deliveries already waiting: none waits longer than the new
 * window from now, and with no window they are sent at once. A longer one leaves them be.
 */
export async function shortenWaiting(
  tx: Transaction,
  webhook: { id: string; workspaceId: string },
  seconds: number,
) {
  await lockQuietWindows(tx, webhook.workspaceId);
  const until = afterWindow(seconds);
  const shortened = await tx
    .update(webhookDeliveries)
    .set({ nextAttemptAt: until })
    .where(
      and(
        eq(webhookDeliveries.webhookId, webhook.id),
        eq(webhookDeliveries.status, 'pending'),
        eq(webhookDeliveries.attempts, 0),
        sql`${webhookDeliveries.nextAttemptAt} > ${until}`,
      ),
    )
    .returning({ id: webhookDeliveries.id });
  if (shortened.length) await tx.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`);
}

/** What a webhook follows, as `dropUnfollowed` reads it from what waits. */
export type WebhookTarget = {
  projectId: string | null;
  mentionAgentId: string | null;
  agentTrigger: WebhookAgentTrigger;
  changeTypes?: readonly WebhookChangeType[] | null;
  statusIds?: readonly string[] | null;
  ignoreTokenWrites?: boolean;
  ignoreIntegrationWrites?: boolean;
};

const textArray = (items: readonly string[]) =>
  sql`ARRAY[${sql.join(
    items.map((item) => sql`${item}`),
    sql`, `,
  )}]::text[]`;
const uuidArray = (items: readonly string[]) =>
  sql`ARRAY[${sql.join(
    items.map((item) => sql`${item}`),
    sql`, `,
  )}]::uuid[]`;

/**
 * Whether a waiting delivery passes a webhook's filters (THR-165), read from what it announces:
 * a kind of change it follows, a status it follows (or no task's), and a writer it does not
 * skip. A folded delivery is kept whole while any of it still passes. Deliveries queued before
 * filters, which stored neither kinds nor statuses, pass those.
 */
function passesFilters({
  changeTypes,
  statusIds,
  ignoreTokenWrites,
  ignoreIntegrationWrites,
}: WebhookTarget) {
  const actor = sql`${webhookDeliveries.payload} -> 'actor'`;
  const allowed = WEBHOOK_SOURCES.filter(
    (source) =>
      !(source === 'token' && ignoreTokenWrites) &&
      !(source === 'github' && ignoreIntegrationWrites),
  );
  // Deliveries queued before `sources` name only their last writer, in the payload's actor.
  const legacy = and(
    sql`true`,
    ignoreTokenWrites
      ? sql`NOT (${actor} ->> 'kind' = 'token' AND ${actor} ->> 'integration' IS NULL)`
      : undefined,
    ignoreIntegrationWrites
      ? sql`(${actor} ->> 'integration') IS DISTINCT FROM 'github'`
      : undefined,
  )!;
  return and(
    sql`true`,
    changeTypes
      ? sql`(${webhookDeliveries.changeTypes} IS NULL OR ${webhookDeliveries.changeTypes} && ${textArray(changeTypes)})`
      : undefined,
    statusIds
      ? sql`(${webhookDeliveries.taskStatusIds} IS NULL OR ${webhookDeliveries.taskStatusIds} && ${uuidArray(statusIds)})`
      : undefined,
    ignoreTokenWrites || ignoreIntegrationWrites
      ? sql`(CASE WHEN ${webhookDeliveries.sources} IS NULL THEN ${legacy}
          ELSE ${webhookDeliveries.sources} && ${textArray(allowed)} END)`
      : undefined,
  )!;
}

const narrows = (target: WebhookTarget) =>
  Boolean(
    target.mentionAgentId ||
      target.projectId ||
      target.changeTypes ||
      target.statusIds ||
      target.ignoreTokenWrites ||
      target.ignoreIntegrationWrites,
  );

/**
 * A waiting notice of a comment that newly mentions the agent, or a new reply to one of its,
 * as stored in `addressed_agent_ids`. Deliveries queued before it are read from the payload,
 * whose `mentions` also holds those an edit kept.
 */
function addressedTo(agentId: string) {
  const mentions = JSON.stringify([{ kind: 'agent', id: agentId }]);
  return sql`coalesce(${webhookDeliveries.addressedAgentIds} @> ${uuidArray([agentId])},
    (${webhookDeliveries.event} IN ('comment.created', 'comment.updated')
      AND coalesce(${webhookDeliveries.payload} -> 'comment' -> 'mentions' @> ${mentions}::jsonb, false))
    OR (${webhookDeliveries.event} = 'comment.created'
      AND coalesce(${webhookDeliveries.payload} -> 'comment' ->> 'replyToAgentId' = ${agentId}, false)))`;
}

/** A waiting notice from a project the agent's scope (THR-215) includes. */
function reachedBy(agentId: string) {
  return sql`EXISTS (
    SELECT FROM ${agents}
    WHERE ${agents.id} = ${agentId}
      AND (${agents.projectScope} = 'all' OR EXISTS (
        SELECT FROM ${agentProjectScopes}
        WHERE ${agentProjectScopes.agentId} = ${agents.id}
          AND ${agentProjectScopes.projectId} = (${webhookDeliveries.payload} ->> 'projectId')::uuid)))`;
}

/**
 * Whether a waiting delivery is one a webhook of this target would have queued. Filters narrow
 * its project's changes, never a linked agent's mentions and replies.
 */
function followedBy(target: WebhookTarget) {
  const { projectId, mentionAgentId, agentTrigger } = target;
  const here = projectId
    ? sql`(${webhookDeliveries.payload} ->> 'projectId') IS NOT DISTINCT FROM ${projectId}`
    : sql`true`;
  const sources = passesFilters({
    projectId,
    mentionAgentId,
    agentTrigger,
    ignoreTokenWrites: target.ignoreTokenWrites,
    ignoreIntegrationWrites: target.ignoreIntegrationWrites,
  });
  const changes = sql`(${here} AND ${passesFilters(target)})`;
  if (!mentionAgentId) return changes;
  const addressed = sql`(${addressedTo(mentionAgentId)} AND ${sources})`;
  const reached = reachedBy(mentionAgentId);
  return agentTrigger === 'project_and_mentions'
    ? sql`((${addressed} OR ${changes}) AND ${reached})`
    : sql`(${addressed} AND ${here} AND ${reached})`;
}

/** Deletes what a webhook has waiting (unattempted, pending or held) that matches `where`. */
async function dropWaiting(tx: Transaction, webhookIds: string[], where: SQL) {
  if (!webhookIds.length) return 0;
  const dropped = await tx
    .delete(webhookDeliveries)
    .where(
      and(
        inArray(webhookDeliveries.webhookId, webhookIds),
        inArray(webhookDeliveries.status, ['pending', 'held']),
        eq(webhookDeliveries.attempts, 0),
        where,
      ),
    )
    .returning({ id: webhookDeliveries.id });
  return dropped.length;
}

/**
 * A webhook whose agent, project, trigger or filters changed drops what it has waiting that it
 * would no longer have queued: of a kind of change, a status or a source its filters leave out
 * (THR-165); for a linked agent's mentions, anything but a comment notice mentioning
 * the agent or a new comment replying to one of its comments; for a project, a notice from
 * another project, unless it also follows the agent's mentions anywhere; and, linked to an
 * agent, a notice from a project the agent does not reach. Retries and claimed deliveries are
 * left alone. Widening drops nothing, as what waits was queued under a narrower target. Under
 * the workspace's webhook lock, which folding writes take before they lock a waiting row.
 * Answers how many deliveries it dropped.
 */
export async function dropUnfollowed(
  tx: Transaction,
  webhook: { id: string; workspaceId: string },
  target: WebhookTarget,
) {
  if (!narrows(target)) return 0;
  await lockQuietWindows(tx, webhook.workspaceId);
  return dropWaiting(tx, [webhook.id], sql`NOT coalesce(${followedBy(target)}, false)`);
}

/**
 * An agent whose project scope narrowed, or that another was merged into, leaves its linked
 * webhooks waiting on notices from projects it can no longer read. They are dropped, as the
 * agent could not act on them; a pause drops nothing, so resuming soon loses no mention. Run in
 * a transaction of its own after the change commits, so it never holds the agent's row while
 * waiting on the workspace's webhook lock. Answers how many deliveries it dropped.
 */
export async function dropUnreached(tx: Transaction, agentId: string) {
  const linked = await tx
    .select({ id: webhooks.id, workspaceId: webhooks.workspaceId })
    .from(webhooks)
    .where(eq(webhooks.mentionAgentId, agentId));
  if (!linked.length) return 0;
  await lockQuietWindows(tx, linked[0]!.workspaceId);
  return dropWaiting(
    tx,
    linked.map(({ id }) => id),
    sql`NOT coalesce(${reachedBy(agentId)}, false)`,
  );
}

/**
 * Someone is still writing a task they have not saved yet, such as a description held as a
 * draft until its pane closes. Like a change, it pushes back what the webhooks that would follow
 * a change to the task have waiting, so they are not woken before the save arrives. Unlike one,
 * it queues nothing and touches no task, log or held delivery: with nothing waiting it changes
 * nothing, and it never brings a delivery forward. Answers how many deliveries it pushed back.
 */
export async function extendWaiting(
  tx: Transaction,
  actor: { userId: string },
  scope: { workspaceId: string; projectId: string; taskId: string; statusId: string },
) {
  const followed = await tx
    .select({
      id: webhooks.id,
      projectId: webhooks.projectId,
      ignoreTokenWrites: webhooks.ignoreTokenWrites,
      quietWindowSeconds: webhooks.quietWindowSeconds,
      projectTrashed: sql<boolean>`${projects.deletedAt} IS NOT NULL`,
      mentionAgentId: webhooks.mentionAgentId,
      agentTrigger: webhooks.agentTrigger,
      agentReaches: agentReaches(scope.projectId),
      changeTypes: webhooks.changeTypes,
      statusIds: webhooks.statusIds,
    })
    .from(webhooks)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, webhooks.workspaceId),
        eq(workspaceMembers.userId, webhooks.userId),
      ),
    )
    .leftJoin(projects, eq(projects.id, webhooks.projectId))
    .where(
      and(
        eq(webhooks.workspaceId, scope.workspaceId),
        eq(webhooks.enabled, true),
        sql`${webhooks.quietWindowSeconds} > 0`,
        // Typing is never a comment, so it is nothing a webhook of mentions alone follows.
        or(isNull(webhooks.mentionAgentId), eq(webhooks.agentTrigger, 'project_and_mentions')),
      ),
    );
  // A description being typed is an edit of a task in its status.
  const change = {
    projectId: scope.projectId,
    entityType: 'task' as const,
    kind: 'updated',
    types: ['edited' as const],
    statuses: { from: scope.statusId, to: scope.statusId },
  };
  const edits = followed.filter((target) => followsChange(target, change, actor));
  // Or the task's creation, still waiting, which the description will complete.
  const completing = await completingCreation(
    tx,
    followed.filter(
      (target) =>
        !edits.includes(target) &&
        mayComplete(target) &&
        followsChange({ ...target, changeTypes: null, statusIds: null }, change, actor),
    ),
    `task:${scope.taskId}`,
  );
  const quiet = [...edits, ...completing];
  if (!quiet.length) return 0;
  const waiting = (ids: string[]) =>
    and(
      inArray(webhookDeliveries.webhookId, ids),
      eq(webhookDeliveries.status, 'pending'),
      eq(webhookDeliveries.attempts, 0),
    );
  // Most keystrokes find nothing waiting, and need not queue behind the workspace's writes.
  const [any] = await tx
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(waiting(quiet.map((target) => target.id)))
    .limit(1);
  if (!any) return 0;
  await lockQuietWindows(tx, scope.workspaceId);
  let extended = 0;
  for (const target of await currentWindows(tx, quiet)) {
    if (target.quietWindowSeconds <= 0) continue;
    const until = afterWindow(target.quietWindowSeconds);
    const rows = await tx
      .update(webhookDeliveries)
      .set({ nextAttemptAt: until })
      .where(and(waiting([target.id]), sql`${webhookDeliveries.nextAttemptAt} < ${until}`))
      .returning({ id: webhookDeliveries.id });
    extended += rows.length;
  }
  return extended;
}
