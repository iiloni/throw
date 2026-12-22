import {
  type ActivityChange,
  GITHUB_STATUS_TRIGGERS,
  type GithubStatusRules,
  type GithubStatusTrigger,
  isClosedCategory,
  type StatusCategory,
  type TaskGithubLink,
} from '@throw/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Transaction } from '../db/client';
import { projectGithubSettings, statuses, tasks } from '../db/schema';
import { parentLosingOpenSubtask } from '../lib/parentAutoComplete';
import { positionInLane } from '../lib/taskPlacement';

type Row = typeof projectGithubSettings.$inferSelect;
type LinkState = TaskGithubLink['state'];

/** Each rule's column on `project_github_settings`. */
export const statusRuleColumns = {
  prDraftOpened: 'prDraftOpenedStatusId',
  prReadyForReview: 'prReadyForReviewStatusId',
  prMerged: 'prMergedStatusId',
  prClosed: 'prClosedStatusId',
  issueClosed: 'issueClosedStatusId',
} as const satisfies Record<GithubStatusTrigger, keyof Row>;

/** A project's rules; a project without settings has every rule off. */
export function statusRulesOf(
  row: Pick<Row, (typeof statusRuleColumns)[GithubStatusTrigger]> | undefined,
) {
  return Object.fromEntries(
    GITHUB_STATUS_TRIGGERS.map((trigger) => [trigger, row?.[statusRuleColumns[trigger]] ?? null]),
  ) as GithubStatusRules;
}

/** The columns a partial rules update writes. */
export function statusRuleSet(rules: Partial<GithubStatusRules>) {
  return Object.fromEntries(
    GITHUB_STATUS_TRIGGERS.filter((trigger) => rules[trigger] !== undefined).map((trigger) => [
      statusRuleColumns[trigger],
      rules[trigger],
    ]),
  ) as Partial<Pick<Row, (typeof statusRuleColumns)[GithubStatusTrigger]>>;
}

/** The project's rules, shared by every repository it follows (ADR 0017). */
export async function loadStatusRules(tx: Transaction, projectId: string) {
  const [row] = await tx
    .select()
    .from(projectGithubSettings)
    .where(eq(projectGithubSettings.projectId, projectId));
  return statusRulesOf(row);
}

// The actions that change a pull request's or issue's state, and the states each can leave it
// in. Others (`edited`, `synchronize`, `labeled`…) refresh a link without moving its task, even
// when they first link it. GitHub does not order its deliveries, so they may come first.
const PR_ACTIONS: Record<string, readonly LinkState[]> = {
  opened: ['draft', 'open'],
  reopened: ['draft', 'open'],
  ready_for_review: ['open'],
  converted_to_draft: ['draft'],
  closed: ['merged', 'closed'],
};
const ISSUE_ACTIONS: Record<string, readonly LinkState[]> = {
  reopened: ['open'],
  closed: ['closed'],
};

/**
 * Whether a delivery reports a change of state that the link's rules answer: an action that
 * changes state and agrees with the item's. `answered` is the link's `ruleState`, the state the
 * last such delivery left it in. An `opened` is only ever the first, so once another state is
 * answered a late one is history that must not pull the task back.
 */
export function changesState(input: {
  kind: TaskGithubLink['kind'];
  action: string | undefined;
  state: LinkState;
  answered: LinkState | null;
}) {
  const { kind, action, state, answered } = input;
  if (action === undefined) return false;
  const actions = kind === 'pr' ? PR_ACTIONS : ISSUE_ACTIONS;
  if (!Object.hasOwn(actions, action) || !actions[action]!.includes(state)) return false;
  return action !== 'opened' || answered === null;
}

/**
 * Which rule a delivery fires for one task, or null (ADR 0017). A rule fires for the first
 * delivery whose action put the item in a state, whether or not another delivery linked it
 * first. A notice of the state already answered fires again only when the link had meanwhile
 * shown another, as when an issue's `reopened` comes after its next `closed`. With several linked pull
 * requests, the task follows them together: a draft does not pull it back while another is
 * ready for review, and it moves on a close only when the last open one closes, as merged when
 * any of them merged. Issues follow the same rule for closing.
 *
 * `others` holds the states of the task's other links of the same kind.
 */
export function statusTrigger(input: {
  kind: TaskGithubLink['kind'];
  action: string | undefined;
  state: LinkState;
  /** The state the link showed before this delivery, null when it makes the link. */
  previous: LinkState | null;
  answered: LinkState | null;
  others: readonly LinkState[];
}): GithubStatusTrigger | null {
  const { kind, state, previous, answered, others } = input;
  if (!changesState(input) || (previous === state && answered === state)) return null;
  const stillOpen = others.some((other) => other === 'open' || other === 'draft');
  if (kind === 'issue') return state === 'closed' && !stillOpen ? 'issueClosed' : null;
  if (state === 'draft') return others.includes('open') ? null : 'prDraftOpened';
  if (state === 'open') return 'prReadyForReview';
  if (stillOpen) return null;
  return state === 'merged' || others.includes('merged') ? 'prMerged' : 'prClosed';
}

export type StatusMove = {
  item: ActivityChange;
  statusTo: { id: string; name: string; category: StatusCategory };
  position: ActivityChange | null;
  /** The parent this took open work from, which may now be complete. */
  leftParentId: string | null;
};

/**
 * Moves a locked, active task to a rule's status as a board move does: `closedAt` is stamped
 * on entering a closed category and cleared on leaving one, and a top-level task going to an
 * open lane takes the top of that lane. A closed lane sorts by closing time and a subtask
 * keeps its place among its siblings. Null when the task is already there or the status is
 * no longer the project's.
 */
export async function moveForRule(
  tx: Transaction,
  task: { taskId: string; projectId: string; workspaceId: string },
  statusId: string,
): Promise<StatusMove | null> {
  const [current] = await tx
    .select({
      statusId: tasks.statusId,
      priority: tasks.priority,
      parentId: tasks.parentId,
      position: tasks.position,
    })
    .from(tasks)
    .where(eq(tasks.id, task.taskId));
  if (!current || current.statusId === statusId) return null;
  if (current.parentId !== null) {
    // The delivery read the parent as active without locking it. Holding its key now waits
    // for a trash in flight, and a trash that committed meanwhile shows here.
    const [parent] = await tx
      .select({ deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, current.parentId))
      .for('key share');
    if (!parent || parent.deletedAt !== null) return null;
  }
  const found = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(
      and(
        eq(statuses.projectId, task.projectId),
        inArray(statuses.id, [current.statusId, statusId]),
      ),
    );
  const from = found.find((status) => status.id === current.statusId);
  const to = found.find((status) => status.id === statusId);
  if (!from || !to) return null;

  const set: PgUpdateSetSource<typeof tasks> = { statusId };
  if (!isClosedCategory(to.category)) set.closedAt = null;
  else if (!isClosedCategory(from.category)) set.closedAt = sql`now()`;
  let position: ActivityChange | null = null;
  if (current.parentId === null && !isClosedCategory(to.category)) {
    const next = await positionInLane(
      tx,
      { workspaceId: task.workspaceId },
      { projectId: task.projectId, statusId, priority: current.priority, parentId: null },
      task.taskId,
    );
    if (next !== null && next !== current.position) {
      set.position = next;
      position = { field: 'position', previous: current.position, requested: next, applied: true };
    }
  }
  await tx.update(tasks).set(set).where(eq(tasks.id, task.taskId));
  return {
    item: {
      field: 'statusId',
      previous: current.statusId,
      requested: statusId,
      previousName: from.name,
      requestedName: to.name,
      applied: true,
    },
    statusTo: to,
    position,
    leftParentId: parentLosingOpenSubtask(
      { parentId: current.parentId, trashed: false, category: from.category },
      { parentId: current.parentId, trashed: false, category: to.category },
    ),
  };
}
