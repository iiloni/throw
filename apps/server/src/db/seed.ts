import {
  deriveProjectKey,
  positionBetween,
  STARTER_STATUSES,
  type StatusCategory,
  taskIdentifier,
} from '@throw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { auth } from '../auth';
import { demoRepository, demoSecret, simulatedEvent } from '../dev/githubEvents';
import { env } from '../env';
import { githubSecretKey } from '../github/config';
import { dispatchGithubEvent } from '../github/dispatch';
import { newWebhookToken } from '../github/secrets';
import { memberWorkspaces } from '../lib/workspaces';
import { makeIcon, makeThumbnail, storeAsset } from '../linkPreviews/images';
import { encryptSecret } from '../webhooks/signing';
import { sql as connection, db, type Transaction } from './client';
import {
  commentActivity,
  comments,
  githubConnections,
  githubDeliveries,
  linkPreviews,
  projectGithubConnections,
  projectGithubSettings,
  projects,
  statuses,
  tags,
  taskActivity,
  taskRelations,
  tasks,
  taskTags,
  user,
} from './schema';
import {
  buildProjectFixtures,
  buildRelationFixtures,
  buildTags,
  type CommentSpec,
  DEMO_LINK_PREVIEWS,
  DEMO_PROJECTS,
  DEMO_RELATIONS,
  HOUSE_COMMENTS,
  HOUSE_CREATED_DAYS_AGO,
  HOUSE_TAGS,
  HOUSE_TASKS,
  type SeededTask,
  type StatusRow,
  type TagSpec,
  type TaskSpec,
  THROW_COMMENTS,
  THROW_CREATED_DAYS_AGO,
  THROW_EXTRA_STATUSES,
  THROW_GITHUB_EVENTS,
  THROW_TAGS,
  THROW_TASKS,
} from './seedFixtures';

/**
 * Idempotent development fixtures. `basic` creates the admin account; `demo`
 * adds a regular user and two sample projects with tags, sizes, descriptions, comments,
 * history, trash and relations between them (`seedFixtures.ts`), and previews of the web
 * links in their text. A project is filled only while it has never had a task, relations only
 * in the run that filled both, and previews only where the workspace has none, so a rerun
 * never duplicates rows or overwrites edits.
 */
const profile = process.env.THROW_SEED_PROFILE ?? 'none';

const ACCOUNTS = {
  admin: { name: 'Admin', email: 'admin@example.com', password: 'adminadmin' },
  user: { name: 'Demo User', email: 'user@example.com', password: 'userpassword' },
};

async function ensureAccount(account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS]) {
  const [existing] = await db.select().from(user).where(eq(user.email, account.email));
  if (existing) return existing.id;
  const result = await auth.api.signUpEmail({ body: account });
  console.log(`Seeded account ${account.email} / ${account.password}`);
  return result.user.id;
}

async function ensureDemoProjects(userId: string) {
  // Signing up made the account's first workspace.
  const [workspace] = await memberWorkspaces(db, userId);
  if (!workspace) return;
  const [existing] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.workspaceId, workspace.id))
    .limit(1);
  if (existing) return;
  let position: string | null = null;
  const rows = DEMO_PROJECTS.map((project) => {
    position = positionBetween(position, null);
    const key = deriveProjectKey(project.name);
    return { ...project, id: uuidv7(), workspaceId: workspace.id, position, key };
  });
  await db.transaction(async (tx) => {
    await tx.insert(projects).values(rows);
    await tx.insert(statuses).values(
      rows.flatMap((project) =>
        STARTER_STATUSES.map((status) => ({
          ...status,
          id: uuidv7(),
          workspaceId: workspace.id,
          projectId: project.id,
          position: positionBetween(null, null),
          isDefault: true,
        })),
      ),
    );
  });
  console.log(`Seeded ${DEMO_PROJECTS.length} demo projects`);
}

type SeededProject = { workspaceId: string; tasks: Map<string, SeededTask> };

/**
 * Lock a seeded project and fill it once: only while it has never had a task. Answers the
 * tasks it made by ref, or null when the project was already filled.
 */
async function ensureDemoContent(
  userId: string,
  name: string,
  fill: (
    tx: Transaction,
    project: typeof projects.$inferSelect,
  ) => Promise<{ count: number; tasks: SeededProject['tasks'] }>,
): Promise<SeededProject | null> {
  const memberships = await memberWorkspaces(db, userId);
  const workspaceIds = memberships.map((workspace) => workspace.id);
  if (workspaceIds.length === 0) return null;
  const [project] = await db
    .select()
    .from(projects)
    .where(
      and(
        inArray(projects.workspaceId, workspaceIds),
        eq(projects.name, name),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  if (!project) return null;
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, project.id))
      .for('update');
    if (!locked || locked.taskCounter > 0) return null;
    const [existing] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.projectId, project.id))
      .limit(1);
    if (existing) return null;
    const { count, tasks: seeded } = await fill(tx, locked);
    await tx
      .update(projects)
      .set({ taskCounter: count })
      .where(and(eq(projects.id, project.id), eq(projects.workspaceId, project.workspaceId)));
    console.log(`Seeded ${count} tasks in ${name}`);
    return { workspaceId: locked.workspaceId, tasks: seeded };
  });
}

async function addStatuses(
  tx: Transaction,
  project: typeof projects.$inferSelect,
  extras: [string, StatusCategory][],
) {
  const allStatuses: (StatusRow & { position: string })[] = await tx
    .select()
    .from(statuses)
    .where(eq(statuses.projectId, project.id));
  for (const [name, category] of extras) {
    if (allStatuses.some((status) => status.name === name)) continue;
    const peers = allStatuses
      .filter((status) => status.category === category)
      .sort((a, b) => (a.position < b.position ? -1 : 1));
    const row = {
      id: uuidv7(),
      workspaceId: project.workspaceId,
      projectId: project.id,
      name,
      category,
      position: positionBetween(peers.at(-1)?.position ?? null, null),
      isDefault: false,
    };
    await tx.insert(statuses).values(row);
    allStatuses.push(row);
  }
  return allStatuses;
}

/** Tags are added only to a project that has none, so a rerun never duplicates them. */
async function ensureTags(
  tx: Transaction,
  project: typeof projects.$inferSelect,
  specs: TagSpec[],
) {
  const existing = await tx
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(eq(tags.projectId, project.id));
  if (existing.length) return existing;
  const rows = buildTags(specs, { workspaceId: project.workspaceId, projectId: project.id });
  await tx.insert(tags).values(rows);
  return rows.map(({ id, name }) => ({ id, name }));
}

async function fillProject(
  tx: Transaction,
  project: typeof projects.$inferSelect,
  userId: string,
  content: {
    statuses: [string, StatusCategory][];
    tags: TagSpec[];
    tasks: TaskSpec[];
    comments: CommentSpec[];
    createdDaysAgo: (index: number) => number;
  },
) {
  const allStatuses = await addStatuses(tx, project, content.statuses);
  const projectTags = await ensureTags(tx, project, content.tags);
  const fixtures = buildProjectFixtures({
    scope: { workspaceId: project.workspaceId, projectId: project.id },
    userId,
    now: new Date(),
    statuses: allStatuses,
    tags: projectTags,
    tasks: content.tasks,
    comments: content.comments,
    createdDaysAgo: content.createdDaysAgo,
  });
  await tx.insert(tasks).values(fixtures.tasks);
  if (fixtures.taskTags.length) await tx.insert(taskTags).values(fixtures.taskTags);
  await tx.insert(taskActivity).values(fixtures.activity);
  if (fixtures.comments.length) {
    await tx.insert(comments).values(fixtures.comments);
    await tx.insert(commentActivity).values(fixtures.commentActivity);
  }
  const byId = new Map(fixtures.tasks.map((task) => [task.id, task]));
  const seeded = new Map<string, SeededTask>();
  for (const [ref, id] of fixtures.refs) {
    const task = byId.get(id)!;
    seeded.set(ref, {
      id,
      projectId: project.id,
      identifier: taskIdentifier(project, task)!,
      createdAt: task.createdAt!,
    });
  }
  return { count: fixtures.tasks.length, tasks: seeded, statuses: allStatuses };
}

async function seedThrowGithub(
  tx: Transaction,
  project: typeof projects.$inferSelect,
  userId: string,
  seeded: Map<string, SeededTask>,
  allStatuses: StatusRow[],
) {
  const connection = {
    id: uuidv7(),
    workspaceId: project.workspaceId,
    repository: demoRepository,
  };
  // A project that follows a repository keeps it, and its history, across re-seeding.
  const [following] = await tx
    .select({ id: projectGithubConnections.connectionId })
    .from(projectGithubConnections)
    .where(eq(projectGithubConnections.projectId, project.id));
  if (following) return;
  const created = await tx
    .insert(githubConnections)
    .values({
      ...connection,
      createdBy: userId,
      webhookToken: newWebhookToken(),
      encryptedWebhookSecret: encryptSecret(demoSecret(env.BETTER_AUTH_SECRET), githubSecretKey),
    })
    .onConflictDoNothing()
    .returning({ id: githubConnections.id });
  // Another project of the workspace connected the repository first, with its own secret, which
  // github-sim could not sign for; the demo history would land in that project's connection.
  if (!created.length) {
    console.log(`Skipped the ${demoRepository} demo connection: the workspace already connects it`);
    return;
  }
  await tx.insert(projectGithubConnections).values({
    projectId: project.id,
    connectionId: connection.id,
    workspaceId: project.workspaceId,
    createdBy: userId,
  });
  const now = Date.now();
  for (const fixture of THROW_GITHUB_EVENTS) {
    const spec =
      'ref' in fixture ? THROW_TASKS.find((task) => task.ref === fixture.ref) : undefined;
    const key = 'ref' in fixture ? seeded.get(fixture.ref)!.identifier : undefined;
    for (const command of fixture.events) {
      const receivedAt = new Date(now - fixture.daysAgo * 86400000);
      const deliveryId = uuidv7();
      const item = simulatedEvent(command, demoRepository, key, {
        now: receivedAt,
        pr: 'pr' in fixture ? fixture.pr : undefined,
        tag: 'v0.1.0',
        title: spec?.title,
      });
      await tx
        .insert(githubDeliveries)
        .values({ connectionId: connection.id, deliveryId, event: item.event, receivedAt });
      const handled = await dispatchGithubEvent(tx, {
        connection: { ...connection, projectIds: [project.id] },
        deliveryId,
        ...item,
      });
      if (handled.status === 'ignored') throw new Error(handled.reason);
      await tx
        .update(githubConnections)
        .set({
          lastDeliveryAt: receivedAt,
          lastDeliveryId: deliveryId,
          lastDeliveryEvent: item.event,
          lastDeliveryStatus: 'ok',
        })
        .where(eq(githubConnections.id, connection.id));
    }
  }
  // Enable rules after replaying the history so the board opens in its curated layout.
  const status = (name: string) => allStatuses.find((s) => s.name === name)!.id;
  await tx.insert(projectGithubSettings).values({
    projectId: project.id,
    prDraftOpenedStatusId: status('In progress'),
    prReadyForReviewStatusId: status('In review'),
    prMergedStatusId: status('Done'),
    prClosedStatusId: status('Cancelled'),
    issueClosedStatusId: status('Done'),
  });
}

const color = (hue: number, saturation: number, lightness: number) =>
  `hsl(${hue % 360}, ${saturation}%, ${lightness}%)`;

/** An abstract page image in the site's color: soft circles behind two lines of "text". */
function drawnImage(hue: number, seed: number) {
  const circles = Array.from({ length: 6 }, (_, i) => {
    const cx = (seed * 137 + i * 251) % 1200;
    const cy = (seed * 89 + i * 173) % 630;
    const r = 60 + ((i * 47 + seed * 31) % 160);
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff" fill-opacity="0.12"/>`;
  }).join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${color(hue, 70, 58)}"/>
        <stop offset="1" stop-color="${color(hue + 35, 65, 36)}"/>
      </linearGradient></defs>
      <rect width="1200" height="630" fill="url(#g)"/>${circles}
      <rect x="120" y="230" width="520" height="56" rx="28" fill="#fff" fill-opacity="0.85"/>
      <rect x="120" y="320" width="380" height="32" rx="16" fill="#fff" fill-opacity="0.55"/>
    </svg>`,
  );
}

/** A site icon in its color, with a different white mark for each site. */
function drawnIcon(hue: number, seed: number) {
  const marks = [
    '<circle cx="64" cy="64" r="30" fill="#fff"/>',
    '<rect x="40" y="40" width="48" height="48" rx="8" fill="#fff" transform="rotate(45 64 64)"/>',
    '<path d="M64 30 L98 94 H30 Z" fill="#fff"/>',
    '<circle cx="64" cy="64" r="28" fill="none" stroke="#fff" stroke-width="14"/>',
  ];
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">
      <rect width="128" height="128" rx="28" fill="${color(hue, 72, 46)}"/>${marks[seed % marks.length]}
    </svg>`,
  );
}

/**
 * Stores the demo links' previews as the worker would have found them, with images drawn here,
 * so they show without the network, in the workspace of the demo's Throw project. Previews it
 * already has are left alone, and none are added while `LINK_PREVIEWS` is off.
 */
async function ensureDemoLinkPreviews(userId: string) {
  if (!env.LINK_PREVIEWS) return;
  const [workspace] = await db
    .select({ id: projects.workspaceId })
    .from(projects)
    .where(
      and(
        inArray(projects.workspaceId, memberWorkspaces(db, userId)),
        eq(projects.name, 'Throw'),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  if (!workspace) return;
  const existing = await db
    .select({ url: linkPreviews.url })
    .from(linkPreviews)
    .where(
      and(
        eq(linkPreviews.workspaceId, workspace.id),
        inArray(
          linkPreviews.url,
          DEMO_LINK_PREVIEWS.map((preview) => preview.url),
        ),
      ),
    );
  const have = new Set(existing.map((row) => row.url));
  const missing = DEMO_LINK_PREVIEWS.filter((preview) => !have.has(preview.url));
  if (!missing.length) return;
  const fetchedAt = new Date();
  const rows = await Promise.all(
    missing.map(async (preview) => {
      const row = { workspaceId: workspace.id, url: preview.url, fetchedAt };
      if (preview.status === 'failed') return { ...row, status: 'failed' as const };
      const seed = DEMO_LINK_PREVIEWS.indexOf(preview);
      const icon = await makeIcon(drawnIcon(preview.hue, seed));
      const image = preview.image ? await makeThumbnail(drawnImage(preview.hue, seed)) : null;
      return {
        ...row,
        status: 'ready' as const,
        title: preview.title,
        description: preview.description,
        siteName: preview.siteName,
        iconHash: icon && (await storeAsset(icon.png, 'image/png')),
        hue: icon?.hue ?? null,
        ...(image && {
          imageHash: await storeAsset(image.data, 'image/webp'),
          imageWidth: image.width,
          imageHeight: image.height,
        }),
      };
    }),
  );
  await db.insert(linkPreviews).values(rows).onConflictDoNothing();
  console.log(`Seeded ${rows.length} link previews`);
}

/** Links the demo projects' tasks, once both were filled in this run. */
async function seedDemoRelations(userId: string, seeded: Record<string, SeededProject>) {
  const workspaceId = Object.values(seeded)[0]!.workspaceId;
  const fixtures = buildRelationFixtures({
    workspaceId,
    userId,
    now: new Date(),
    task: ({ project, ref }) => {
      const task = seeded[project]?.tasks.get(ref);
      if (!task) throw new Error(`Unknown task "${ref}" in ${project}`);
      return task;
    },
    relations: DEMO_RELATIONS,
  });
  await db.transaction(async (tx) => {
    await tx.insert(taskRelations).values(fixtures.relations);
    await tx.insert(taskActivity).values(fixtures.activity);
  });
  console.log(`Seeded ${fixtures.relations.length} task relations`);
}

if (profile === 'basic' || profile === 'demo') {
  const adminId = await ensureAccount(ACCOUNTS.admin);
  if (profile === 'demo') {
    await ensureAccount(ACCOUNTS.user);
    await ensureDemoProjects(adminId);
    const throwProject = await ensureDemoContent(adminId, 'Throw', async (tx, project) => {
      const filled = await fillProject(tx, project, adminId, {
        statuses: THROW_EXTRA_STATUSES,
        tags: THROW_TAGS,
        tasks: THROW_TASKS,
        comments: THROW_COMMENTS,
        createdDaysAgo: THROW_CREATED_DAYS_AGO,
      });
      await seedThrowGithub(tx, project, adminId, filled.tasks, filled.statuses);
      return filled;
    });
    const houseProject = await ensureDemoContent(adminId, 'House move', (tx, project) =>
      fillProject(tx, project, adminId, {
        statuses: [],
        tags: HOUSE_TAGS,
        tasks: HOUSE_TASKS,
        comments: HOUSE_COMMENTS,
        createdDaysAgo: HOUSE_CREATED_DAYS_AGO,
      }),
    );
    if (throwProject && houseProject)
      await seedDemoRelations(adminId, { Throw: throwProject, 'House move': houseProject });
    await ensureDemoLinkPreviews(adminId);
  }
} else if (profile !== 'none') {
  throw new Error(`Unknown THROW_SEED_PROFILE "${profile}". Use none, basic or demo.`);
}

await connection.end();
