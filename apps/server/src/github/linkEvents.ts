import { type ActivityChange, githubItemUrl } from '@throw/shared';
import { and, eq, inArray, not, or, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { Transaction } from '../db/client';
import { taskGithubLinks as links, projects, tasks } from '../db/schema';
import { completeParent, type ParentCompletion } from '../lib/parentAutoComplete';
import type { GithubEventHandler } from './dispatch';
import {
  activeTask,
  type LinkRow,
  type LinkTask,
  linkChange,
  recordGithubChange,
  recordLink,
  taskFields,
} from './linkData';
import { reconcileSignals } from './linkSignals';
import {
  changesState,
  loadStatusRules,
  moveForRule,
  type StatusMove,
  statusTrigger,
} from './statusRules';

const item = z.object({
  number: z.int().positive().max(2147483647),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  updated_at: z.iso.datetime(),
});
/** An issue, or what pull requests and issues share, as GitHub describes it. */
export const itemSchema = item;
/** A pull request as GitHub's webhooks and REST API describe it. */
export const pullRequestSchema = item.extend({
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  merged_at: z.iso.datetime().nullish(),
  merge_commit_sha: z.string().nullish(),
  head: z.object({ ref: z.string(), sha: z.string() }),
});
export function taskNumbers(key: string, text: string) {
  return [
    ...new Set(
      Array.from(text.matchAll(/\b([a-z][a-z0-9]*)-([1-9]\d*)\b/gi))
        .filter((m) => m[1]!.toUpperCase() === key.toUpperCase())
        .map((m) => Number(m[2]))
        .filter((n) => n <= 2147483647),
    ),
  ];
}
type Item = z.infer<typeof item>;
type PullRequest = z.infer<typeof pullRequestSchema>;

/** What a link shows of a GitHub item, with the date that orders it against other reports. */
export function itemMetadata(data: Item, pull?: PullRequest) {
  const state: LinkRow['state'] =
    pull?.merged || pull?.merged_at
      ? 'merged'
      : data.state === 'closed'
        ? 'closed'
        : pull?.draft
          ? 'draft'
          : 'open';
  return {
    title: data.title,
    state,
    sourceUpdatedAt: new Date(data.updated_at),
    headSha: pull?.head.sha ?? null,
    branch: pull?.head.ref ?? null,
    mergeCommitSha: pull?.merge_commit_sha ?? null,
    mergedAt: pull?.merged_at ? new Date(pull.merged_at) : null,
  };
}

/** Adds a task's link to an item, or refreshes the one it has. Records and notifies nothing. */
export async function writeLink(
  tx: Transaction,
  source: {
    connectionId: string;
    repo: string;
    kind: LinkRow['kind'];
    number: number;
    // A manual link can lack a GitHub update time until the first successful read.
    metadata: Pick<LinkRow, keyof ReturnType<typeof itemMetadata>> & {
      ruleState?: LinkRow['ruleState'];
    };
    /** Any link to the same item, whose reviews and checks a new one takes. */
    known?: LinkRow;
  },
  task: LinkTask,
  link: LinkRow | null,
) {
  const { connectionId, repo, kind, number, metadata, known } = source;
  const head = metadata.headSha;
  const sameHead = known?.headSha === head;
  const signals =
    kind === 'pr' && (!link || link.headSha !== head)
      ? await reconcileSignals(tx, connectionId, repo, number, head, {
          ...(link ?? known),
          runs: sameHead ? known?.runs : null,
          checksSummary: sameHead ? known?.checksSummary : null,
        })
      : {};
  if (link) {
    const [updated] = await tx
      .update(links)
      .set({ ...metadata, ...signals })
      .where(eq(links.id, link.id))
      .returning();
    return updated ?? link;
  }
  const [created] = await tx
    .insert(links)
    .values({
      ...metadata,
      ...signals,
      id: uuidv7(),
      taskId: task.taskId,
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      repo,
      kind,
      number,
      url: githubItemUrl(repo, kind, number),
    })
    .returning();
  return created!;
}

const ignored = (reason: string) => ({ status: 'ignored' as const, reason });
const action = z.object({ action: z.string() });
export const handleItem: GithubEventHandler = async (tx, { connection, event, payload }) => {
  const kind = event === 'issues' ? 'issue' : 'pr';
  const pull = kind === 'pr' ? pullRequestSchema.safeParse(payload.pull_request).data : undefined;
  const data = kind === 'issue' ? item.safeParse(payload.issue).data : pull;
  if (!data) return ignored('Missing GitHub item metadata');
  const repo = connection.repository.toLowerCase();
  const { projectId } = connection;
  const [project] = await tx
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) return ignored('Project removed');
  const numbers = taskNumbers(project.key, [pull?.head.ref, data.title].join(' '));
  const matching = and(
    eq(links.projectId, projectId),
    eq(links.kind, kind),
    eq(links.repo, repo),
    eq(links.number, data.number),
  );
  // The project's rules, whichever of its repositories the delivery is for.
  const rules = await loadStatusRules(tx, projectId);
  const ruling = Object.values(rules).some((statusId) => statusId !== null);
  const named = or(
    inArray(tasks.number, numbers),
    inArray(tasks.id, tx.select({ id: links.taskId }).from(links).where(matching)),
  );
  // A rule may close a subtask and so complete its parent. The parents are held with the tasks
  // themselves, all in id order, as every write that holds several tasks takes them. A subtask
  // given another parent between these reads has that one held later, when it completes.
  if (ruling) {
    const family = await tx
      .select({ id: tasks.id, parentId: tasks.parentId })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), named));
    const ids = family.flatMap(({ id, parentId }) => (parentId ? [id, parentId] : [id]));
    if (ids.length)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), inArray(tasks.id, ids)))
        .orderBy(tasks.id)
        .for('no key update');
  }
  const rows = await tx
    .select({ task: taskFields, link: links })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(links, and(eq(links.taskId, tasks.id), matching))
    .where(and(eq(tasks.projectId, projectId), activeTask(tx), named))
    .orderBy(tasks.id)
    // Held for update, as a status rule may move them; ordered so deliveries take them in turn.
    .for('no key update', { of: tasks });
  const metadata = itemMetadata(data, pull);
  const { state, sourceUpdatedAt } = metadata;
  // A delivery older than the newest report of the item, on any task's link, writes nothing
  // and links no other task. GitHub does not order deliveries, so an `opened` may follow a
  // `labeled` that reported a later update: while the newest report still shows its state, that
  // change of state is answered on the links that show it.
  const [newest] = await tx
    .select({ state: links.state, at: links.sourceUpdatedAt })
    .from(links)
    .where(matching)
    .orderBy(sql`${links.sourceUpdatedAt} DESC NULLS LAST`)
    .limit(1);
  const stale = !!newest?.at && newest.at > sourceUpdatedAt;
  if (stale && newest.state !== state) return { status: 'ok' };
  const source = {
    connectionId: connection.id,
    repo,
    kind,
    number: data.number,
    metadata,
    known: rows.find(({ link }) => link)?.link ?? undefined,
  } as const;
  const ruled = rows.length > 0 && ruling;
  // The tasks' other links of this kind, which decide a rule for a task with several.
  const others = ruled
    ? await tx
        .select({ taskId: links.taskId, state: links.state })
        .from(links)
        .where(
          and(
            inArray(
              links.taskId,
              rows.map(({ task }) => task.taskId),
            ),
            eq(links.kind, kind),
            not(and(eq(links.repo, repo), eq(links.number, data.number))!),
          ),
        )
    : [];
  const deliveryAction = action.safeParse(payload).data?.action;
  const changed: { task: LinkTask; link?: ActivityChange; move: StatusMove | null }[] = [];
  for (const { task, link } of rows) {
    if (stale && link?.state !== state) continue;
    const answered = link ? link.ruleState : null;
    const answers = changesState({ kind, action: deliveryAction, state, answered });
    const ruleState = answers ? state : answered;
    // A late pull request `opened` is older than the state already answered: the link keeps
    // what it shows, including a merge it may already report.
    const superseded = link && kind === 'pr' && deliveryAction === 'opened' && !answers;
    let linkItem: ActivityChange | undefined;
    if (stale || superseded) {
      // Only the server's marker changes, so the synced `updatedAt` is left as it was.
      if (link && ruleState !== answered)
        await tx
          .update(links)
          .set({ ruleState, updatedAt: link.updatedAt })
          .where(eq(links.id, link.id));
    } else {
      const written = await writeLink(
        tx,
        { ...source, metadata: { ...metadata, ruleState } },
        task,
        link,
      );
      if (link?.state !== state) linkItem = linkChange(written, link?.state ?? null, state);
    }
    const trigger =
      ruled &&
      statusTrigger({
        kind,
        action: deliveryAction,
        state,
        previous: link?.state ?? null,
        answered,
        others: others.filter((other) => other.taskId === task.taskId).map((o) => o.state),
      });
    const target = trigger ? rules[trigger] : null;
    const move = target ? await moveForRule(tx, task, target) : null;
    changed.push({ task, link: linkItem, move });
  }
  // Every move is made before any is recorded: recording takes the workspace's webhook lock,
  // and subtasks closed together complete their parent once. A parent this delivery's own rule
  // moved stays where the rule put it.
  const completions = new Map<string, ParentCompletion>();
  for (const parentId of new Set(changed.map(({ move }) => move?.leftParentId ?? null))) {
    if (!parentId || changed.some(({ task, move }) => move && task.taskId === parentId)) continue;
    const completion = await completeParent(
      tx,
      { projectId, workspaceId: connection.workspaceId },
      parentId,
    );
    if (completion) completions.set(parentId, completion);
  }
  // A completed parent is recorded after the subtasks that completed it.
  for (const { task, link, move } of changed)
    if (!completions.has(task.taskId)) await recordGithubChange(tx, task, { link, move });
  for (const { task, ...move } of completions.values()) {
    const { id: taskId, ...rest } = task;
    const link = changed.find((change) => change.task.taskId === taskId)?.link;
    await recordGithubChange(tx, { taskId, ...rest, key: project.key }, { link, move });
  }
  return { status: 'ok' };
};

const push = z.object({
  after: z.string(),
  ref: z.string().startsWith('refs/heads/'),
});
/** A push names no PR. Its tip and branch can identify an already linked open PR. */
export const handlePush: GithubEventHandler = async (tx, { connection, payload }) => {
  const data = push.safeParse(payload).data;
  if (!data) return ignored('Missing push metadata');
  const repo = connection.repository.toLowerCase();
  const branch = data.ref.slice('refs/heads/'.length);
  const known = await tx
    .selectDistinctOn([links.number])
    .from(links)
    .where(
      and(
        eq(links.projectId, connection.projectId),
        eq(links.repo, repo),
        eq(links.kind, 'pr'),
        inArray(links.state, ['draft', 'open']),
        eq(links.headSha, data.after),
        eq(links.branch, branch),
      ),
    );
  if (!known.length) return ignored('No linked pull request has this branch and tip');
  const [project] = await tx
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, connection.projectId));
  if (!project) return ignored('Project removed');
  const numbers = taskNumbers(project.key, branch);
  if (!numbers.length) return ignored('Branch names no tasks in this project');
  const mentioned = await tx
    .select(taskFields)
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.projectId, connection.projectId),
        inArray(tasks.number, numbers),
        activeTask(tx),
      ),
    )
    .orderBy(tasks.id)
    .for('share', { of: tasks });
  for (const source of known) {
    for (const task of mentioned) {
      const [added] = await tx
        .insert(links)
        .values({
          ...source,
          id: uuidv7(),
          taskId: task.taskId,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();
      if (added) await recordLink(tx, task, added, null, added.state);
    }
  }
  return { status: 'ok' };
};
