import { z } from 'zod';
import { timestampSchema, txidResponseSchema } from './sync';

/**
 * A workspace's connections to GitHub repositories, and the projects that follow them (ADR
 * 0017). Server-only, never synced.
 */

export const GITHUB_HEADERS = {
  event: 'X-GitHub-Event',
  delivery: 'X-GitHub-Delivery',
  signature: 'X-Hub-Signature-256',
} as const;

/** Pasted into the GitHub webhook's Secret field. */
export const GITHUB_WEBHOOK_SECRET_PREFIX = 'throw_ghsec_';

/** The inbound path, followed by the connection's URL token. */
export const GITHUB_WEBHOOK_PATH = '/api/integrations/github/webhooks';

/** GitHub caps a webhook payload at 25 MB. */
export const MAX_GITHUB_WEBHOOK_BYTES = 25 * 1024 * 1024;

// GitHub's rules: owners are 1–39 letters, digits or inner hyphens; repository names are
// letters, digits, `.`, `-` and `_`, other than `.` and `..`.
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

/**
 * `owner/repo` from what a person pastes: the name itself, or the repository's address in
 * any of the forms GitHub shows (`https://github.com/o/r`, `…/o/r.git`, `git@github.com:o/r`).
 * Null when it names no repository.
 */
export function parseGithubRepository(input: string): string | null {
  let value = input.trim();
  const ssh = /^git@[^:/\s]+:(.+)$/.exec(value);
  if (ssh) value = ssh[1]!;
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return null;
    }
  }
  const parts = value
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  return OWNER.test(owner) && REPO.test(repo) ? `${owner}/${repo}` : null;
}

/** GitHub compares owner and repository names without regard to case. */
export const sameGithubRepository = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const githubRepositorySchema = z
  .string()
  .max(300)
  .transform((value, context) => {
    const parsed = parseGithubRepository(value);
    if (!parsed) {
      context.addIssue({ code: 'custom', message: 'Enter a repository as owner/name' });
      return z.NEVER;
    }
    return parsed;
  });

/**
 * `webhook`: Throw receives GitHub's signed webhooks and calls nothing. `token`: it also holds
 * a personal access token for the integration's later calls to GitHub. A GitHub App mode is
 * planned (ADR 0017) and would add its own value.
 */
export const githubAuthModeSchema = z.enum(['webhook', 'token']);
export type GithubAuthMode = z.infer<typeof githubAuthModeSchema>;

/** A personal access token: printable, without spaces. GitHub's own formats vary by host. */
export const githubTokenSchema = z
  .string()
  .trim()
  .min(20)
  .max(255)
  .regex(/^[\x21-\x7e]+$/, 'Paste the whole token');

const tokenModeNeedsToken = {
  message: 'A token connection needs a token, and only it takes one',
  path: ['token'],
};
const createConnectionFields = {
  repository: githubRepositorySchema,
  authMode: githubAuthModeSchema.default('webhook'),
  token: githubTokenSchema.optional(),
};

/** Connects a project to a repository (`POST …/projects/:projectId`). */
export const createGithubConnectionSchema = z
  .strictObject(createConnectionFields)
  .refine(
    (body) => (body.authMode === 'token') === (body.token !== undefined),
    tokenModeNeedsToken,
  );

/**
 * Connects a workspace to a repository (`POST …/workspaces/:workspaceId/connections`), and binds
 * the projects named, which must be the workspace's own.
 */
export const createGithubRepositoryConnectionSchema = z
  .strictObject({
    ...createConnectionFields,
    projectIds: z.array(z.uuid()).max(100).optional(),
  })
  .refine(
    (body) => (body.authMode === 'token') === (body.token !== undefined),
    tokenModeNeedsToken,
  );

/**
 * The events a project can move tasks on (ADR 0017), each to one of its own statuses. Every
 * rule is off until a status is chosen for it.
 *
 * - `prDraftOpened`: a linked pull request opens, reopens or is converted to a draft.
 * - `prReadyForReview`: a linked pull request opens or reopens ready for review, or leaves
 *   draft (`ready_for_review`).
 * - `prMerged` / `prClosed`: the task's last open pull request closes; merged when any of the
 *   task's pull requests merged.
 * - `issueClosed`: the task's last open linked issue closes.
 */
export const GITHUB_STATUS_TRIGGERS = [
  'prDraftOpened',
  'prReadyForReview',
  'prMerged',
  'prClosed',
  'issueClosed',
] as const;
export type GithubStatusTrigger = (typeof GITHUB_STATUS_TRIGGERS)[number];

/** Each trigger's target status, or null when the rule is off. */
export const githubStatusRulesSchema = z.object({
  prDraftOpened: z.uuid().nullable(),
  prReadyForReview: z.uuid().nullable(),
  prMerged: z.uuid().nullable(),
  prClosed: z.uuid().nullable(),
  issueClosed: z.uuid().nullable(),
});
export type GithubStatusRules = z.infer<typeof githubStatusRulesSchema>;

export const NO_GITHUB_STATUS_RULES: GithubStatusRules = {
  prDraftOpened: null,
  prReadyForReview: null,
  prMerged: null,
  prClosed: null,
  issueClosed: null,
};

/** The rules a request changes. A rule it leaves out keeps its status. */
export const githubStatusRulesUpdateSchema = githubStatusRulesSchema.partial().strict();

const updateConnectionFields = {
  repository: githubRepositorySchema,
  authMode: githubAuthModeSchema,
  token: githubTokenSchema,
  enabled: z.boolean(),
};
const webhookTakesNoToken = {
  message: 'A webhook-only connection takes no token',
  path: ['token'],
};

/**
 * `token` replaces the stored token. Switching to `webhook` forgets it; switching to `token`
 * needs one unless the connection already holds it. Through a project, `statusRules` changes
 * the project's rules, which every repository it follows shares.
 */
export const updateGithubConnectionSchema = z
  .strictObject({ ...updateConnectionFields, statusRules: githubStatusRulesUpdateSchema })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Change at least one field')
  .refine(
    (body) => !(body.authMode === 'webhook' && body.token !== undefined),
    webhookTakesNoToken,
  );

/** Changes a workspace's connection, for every project that follows it. */
export const updateGithubRepositoryConnectionSchema = z
  .strictObject(updateConnectionFields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Change at least one field')
  .refine(
    (body) => !(body.authMode === 'webhook' && body.token !== undefined),
    webhookTakesNoToken,
  );

/** `PATCH …/projects/:projectId/status-rules`: the rules named change, the others stay. */
export const updateGithubStatusRulesSchema = githubStatusRulesUpdateSchema.refine(
  (body) => Object.keys(body).length > 0,
  'Change at least one rule',
);

/**
 * `ok`: a handler took it, or it was GitHub's ping. `ignored`: verified, but nothing in Throw
 * follows that event yet, or the connection is off. `error`: refused, with the reason.
 */
export const githubDeliveryStatusSchema = z.enum(['ok', 'ignored', 'error']);
export type GithubDeliveryStatus = z.infer<typeof githubDeliveryStatusSchema>;

export const githubDeliverySchema = z.object({
  at: timestampSchema,
  /** GitHub's `X-GitHub-Delivery`, when the request had one. */
  id: z.string().nullable(),
  event: z.string().nullable(),
  status: githubDeliveryStatusSchema,
  /** Why it was ignored or refused. */
  detail: z.string().nullable(),
});
export type GithubDelivery = z.infer<typeof githubDeliverySchema>;

/** A workspace's connection to one repository, which any number of its projects follow. */
export const githubRepositoryConnectionSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  repository: z.string(),
  authMode: githubAuthModeSchema,
  enabled: z.boolean(),
  /** Whether a token is stored. The token itself is never returned. */
  hasToken: z.boolean(),
  /** Where GitHub sends this repository's webhooks. Not a secret: deliveries must be signed. */
  webhookUrl: z.string(),
  createdAt: timestampSchema,
  lastDelivery: githubDeliverySchema.nullable(),
  /** The projects that follow it, in the trash or not. */
  projectIds: z.array(z.uuid()),
});
export type GithubRepositoryConnection = z.infer<typeof githubRepositoryConnectionSchema>;

export const githubRepositoryConnectionsResponseSchema = z.object({
  connections: z.array(githubRepositoryConnectionSchema),
});
export const githubRepositoryConnectionResponseSchema = z.object({
  connection: githubRepositoryConnectionSchema,
});
/** The webhook secret is returned once, when it is made. */
export const githubRepositoryConnectionSecretResponseSchema = z.object({
  secret: z.string(),
  connection: githubRepositoryConnectionSchema,
});

/** A repository as one project follows it. */
export const githubConnectionSchema = z.object({
  /** The workspace connection's ID. Absent from servers older than workspace connections. */
  id: z.uuid().optional(),
  projectId: z.uuid(),
  workspaceId: z.uuid(),
  repository: z.string(),
  authMode: githubAuthModeSchema,
  enabled: z.boolean(),
  /** Whether a token is stored. The token itself is never returned. */
  hasToken: z.boolean(),
  /** Where GitHub sends this repository's webhooks. Not a secret: deliveries must be signed. */
  webhookUrl: z.string(),
  createdAt: timestampSchema,
  lastDelivery: githubDeliverySchema.nullable(),
  /**
   * The project's status rules, which every repository it follows shares. Absent from servers
   * older than the status rules, which cannot store them.
   */
  statusRules: githubStatusRulesSchema.optional(),
  /**
   * Whether the project can import this repository's history now: the connection is on and
   * holds a token. Absent from servers older than the import.
   */
  canBackfill: z.boolean().optional(),
});
export type GithubConnection = z.infer<typeof githubConnectionSchema>;

/**
 * A project's GitHub settings (`GET …/projects/:projectId`). `connection` is the repository the
 * project followed first, for clients that know only one; `connections` lists all of them and
 * `statusRules` the project's rules, both absent from servers older than workspace connections.
 */
export const githubConnectionResponseSchema = z.object({
  connection: githubConnectionSchema.nullable(),
  connections: z.array(githubConnectionSchema.extend({ id: z.uuid() })).optional(),
  statusRules: githubStatusRulesSchema.optional(),
});

/** The webhook secret is returned once, when it is made. */
export const githubConnectionSecretResponseSchema = z.object({
  secret: z.string(),
  connection: githubConnectionSchema,
});
/**
 * Connecting a project to a repository the workspace already connects binds it to that
 * connection, whose secret is not shown again: `secret` is null then.
 */
export const githubConnectResponseSchema = githubConnectionSecretResponseSchema.extend({
  secret: z.string().nullable(),
});

export const githubStatusRulesResponseSchema = z.object({ statusRules: githubStatusRulesSchema });

export type CreateGithubConnection = z.input<typeof createGithubConnectionSchema>;
export type UpdateGithubConnection = z.input<typeof updateGithubConnectionSchema>;
export type CreateGithubRepositoryConnection = z.input<
  typeof createGithubRepositoryConnectionSchema
>;
export type UpdateGithubRepositoryConnection = z.input<
  typeof updateGithubRepositoryConnectionSchema
>;
export type GithubConnectionResponse = z.infer<typeof githubConnectionResponseSchema>;

const kind = z.enum(['pr', 'issue']);
const state = z.enum(['draft', 'open', 'merged', 'closed']);
export const githubChecksSchema = z.object({
  state: z.enum(['passing', 'failing', 'pending', 'neutral']),
  passed: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  pending: z.int().nonnegative(),
});
export const taskGithubLinkSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  repo: z.string(),
  kind,
  number: z.int().positive(),
  url: z.url(),
  title: z.string(),
  state,
  reviewDecision: z.enum(['approved', 'changes_requested', 'pending']).nullable(),
  checksSummary: githubChecksSchema.nullable(),
  branch: z.string().nullable(),
  mergeCommitSha: z.string().nullable(),
  mergedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type TaskGithubLink = z.infer<typeof taskGithubLinkSchema>;

export function parseGithubLink(url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d*)\/?$/i.exec(
    url,
  );
  if (!match || !parseGithubRepository(match[1]!) || Number(match[3]) > 2147483647) return null;
  const repo = match[1]!.toLowerCase();
  const kind = match[2]!.toLowerCase() === 'pull' ? 'pr' : 'issue';
  const number = Number(match[3]);
  return { repo, kind, number, url: githubItemUrl(repo, kind, number) } as const;
}
export function githubItemUrl(repo: string, kind: TaskGithubLink['kind'], number: number) {
  return `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`;
}
export const linkGithubRequestSchema = z.object({
  url: z
    .string()
    .max(512)
    .refine((url) => !!parseGithubLink(url), 'Enter a GitHub pull request or issue URL'),
  title: z.string().trim().min(1).max(1024).optional(),
  state: state.optional(),
});

/**
 * A pull request or issue as GitHub tells it now, offered by the Link to GitHub picker before
 * it is linked (THR-175). Never stored.
 */
export const githubItemSchema = z.object({
  repo: z.string(),
  kind,
  number: z.int().positive(),
  url: z.url(),
  title: z.string(),
  state,
  updatedAt: timestampSchema,
});
export type GithubItem = z.infer<typeof githubItemSchema>;

/** The longest search the picker sends. The server trims it further to fit GitHub’s 256 with the repository. */
export const GITHUB_ITEM_QUERY_MAX = 200;

/**
 * `GET /api/integrations/github/projects/:projectId/items`: the recently updated items of the
 * repositories the project follows and has on, or those that match `q`, or the item numbered
 * `number` (in `repo` alone, when given).
 */
export const githubItemsQuerySchema = z.object({
  q: z.string().max(GITHUB_ITEM_QUERY_MAX).optional(),
  number: z.coerce.number().int().positive().max(2147483647).optional(),
  repo: z.string().max(300).optional(),
});
export type GithubItemsQuery = z.input<typeof githubItemsQuerySchema>;

/**
 * Why GitHub did not answer fully for a repository: it has no token (`token`), its rate limit
 * is used up (`limited`), it could not be read (`unavailable`), or the token cannot read its
 * issues, so only pull requests are offered (`issues`). A reason a later server adds reads as
 * `unavailable`.
 */
export const githubItemsGapSchema = z.object({
  repo: z.string(),
  reason: z.enum(['token', 'limited', 'unavailable', 'issues']).catch('unavailable'),
});
export type GithubItemsGap = z.infer<typeof githubItemsGapSchema>;
export const githubItemsResponseSchema = z.object({
  items: z.array(githubItemSchema),
  gaps: z.array(githubItemsGapSchema),
});
export type GithubItemsResponse = z.infer<typeof githubItemsResponseSchema>;

export const createGithubReleaseSchema = z.strictObject({
  repo: githubRepositorySchema,
  tagName: z.string().trim().min(1).max(1024),
  name: z.string().max(2048).nullable().optional(),
  targetCommitish: z.string().max(1024).nullable().optional(),
  isDraft: z.boolean().optional(),
  isPrerelease: z.boolean().optional(),
  publishedAt: timestampSchema.nullable().optional(),
});
export type CreateGithubRelease = z.input<typeof createGithubReleaseSchema>;
export const githubReleaseSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  repo: z.string(),
  tagName: z.string(),
  name: z.string().nullable(),
  url: z.url(),
  targetCommitish: z.string().nullable(),
  source: z.enum(['release', 'tag', 'manual']),
  isDraft: z.boolean(),
  isPrerelease: z.boolean(),
  publishedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export const githubReleaseWriteSchema = githubReleaseSchema.extend(txidResponseSchema.shape);
export const releaseBindingResponseSchema = txidResponseSchema.extend({ bound: z.boolean() });
export type GithubRelease = z.infer<typeof githubReleaseSchema>;
export const githubReleasesResponseSchema = z.object({ releases: z.array(githubReleaseSchema) });
export const taskGithubReleaseSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  releaseId: z.uuid(),
  matchedBy: z.enum(['manual', 'window', 'ancestry']),
  createdAt: timestampSchema,
});
export type TaskGithubRelease = z.infer<typeof taskGithubReleaseSchema>;

/**
 * What importing one repository's GitHub history into a project did (`POST …/backfill`). A
 * second run over the same history adds and changes nothing.
 */
export const githubBackfillResultSchema = z.object({
  /** Pull requests read from GitHub, linked or not. */
  prsScanned: z.int().nonnegative(),
  linksAdded: z.int().nonnegative(),
  /** Links that now show something else. One only brought up to date unseen does not count. */
  linksUpdated: z.int().nonnegative(),
  /** Releases added or changed. */
  releasesSynced: z.int().nonnegative(),
  /** Tasks bound to the release that shipped them. */
  bindingsAdded: z.int().nonnegative(),
  /** GitHub holds more pull requests or releases than one run reads. */
  truncated: z.boolean(),
});
export type GithubBackfillResult = z.infer<typeof githubBackfillResultSchema>;
