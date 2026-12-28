import type {
  CreateAgent,
  CreateAttachment,
  CreateComment,
  CreateCommentReaction,
  CreateGithubConnection,
  CreateGithubRelease,
  CreateGithubRepositoryConnection,
  CreateMcpToken,
  CreateProject,
  CreateStatus,
  CreateTag,
  CreateTask,
  CreateTaskRelation,
  CreateWebhook,
  CreateWorkspace,
  GithubItemsQuery,
  GithubStatusRules,
  MarkCommentReads,
  MarkNotificationsRead,
  OauthApproval,
  PushSubscriptionInput,
  RefreshLinkPreview,
  ReleasesResponse,
  ReportTimeZone,
  RequestLinkPreviews,
  SaveReminder,
  SaveReminderSettings,
  SetProjectIcon,
  SetWebhookQuietMode,
  TagWriteResponse,
  TxidResponse,
  UpdateAgent,
  UpdateAttachment,
  UpdateComment,
  UpdateGithubConnection,
  UpdateGithubRepositoryConnection,
  UpdateMcpToken,
  UpdateNotificationSettings,
  UpdateOauthGrant,
  UpdateProject,
  UpdateStatus,
  UpdateTag,
  UpdateTask,
  UpdateTaskResponse,
  UpdateWebhook,
  UpdateWorkspace,
  VersionInfo,
} from '@throw/shared';
import {
  agentSchema,
  agentsResponseSchema,
  attachmentAccessSchema,
  attachmentLimitsSchema,
  attachmentWriteSchema,
  createMcpTokenResponseSchema,
  githubBackfillResultSchema,
  githubConnectionResponseSchema,
  githubConnectionSecretResponseSchema,
  githubConnectResponseSchema,
  githubItemsResponseSchema,
  githubReleasesResponseSchema,
  githubReleaseWriteSchema,
  githubRepositoryConnectionResponseSchema,
  githubRepositoryConnectionSecretResponseSchema,
  githubRepositoryConnectionsResponseSchema,
  githubStatusRulesResponseSchema,
  type linkGithubRequestSchema,
  mcpTokenSchema,
  mcpTokensResponseSchema,
  mentionablesResponseSchema,
  notificationSettingsResponseSchema,
  oauthCallbackSchema,
  oauthConsentSchema,
  oauthGrantsSchema,
  pushKeySchema,
  releaseBindingResponseSchema,
  reminderSettingsSchema,
  testPushResponseSchema,
  txidResponseSchema,
  webhookQueuedSchema,
  webhookQuietModeSchema,
  webhookResponseSchema,
  webhookSecretResponseSchema,
  webhooksResponseSchema,
  webhookTestResponseSchema,
} from '@throw/shared';
import { z } from 'zod';
import { getAuthToken } from './auth';
import {
  compatibleFetch,
  credentialsFor,
  ensureAttachmentSyncSupport,
  ensureCommentReactionsSupport,
  ensureCommentReadsSupport,
  ensureCommentRepliesSupport,
  ensureCompatible,
  ensureCustomProjectIconsSupport,
  ensureGithubReleasesSupport,
  ensureInstructionsSupport,
  ensureLinkPreviewsSupport,
  ensureNotificationsSupport,
  ensureRemindersSupport,
  ensureStatusColorSupport,
  ensureTaskSizeSupport,
  mayBeOwnAnswer,
  observeProtocolResponse,
  observeSignedOut,
  protocolHeaders,
  unheldFetch,
} from './compatibility';
import { getServerUrl } from './serverUrl';
import { refuseHeld } from './signOutMark';
import type { SignalFor } from './unanswered';
import { uploadFetch } from './uploadFetch';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Refused because it went with a token this device has since replaced. */
    readonly staleToken = false,
    /** Seconds to wait before trying again, when the server says. */
    readonly retryAfter?: number,
    /**
     * Whether Throw's server itself turned the request down. A proxy or a firewall in front of it,
     * or a server without the route, says nothing about the request.
     */
    readonly refused = false,
  ) {
    super(message);
  }
}

export type LinkGithubRequest = z.input<typeof linkGithubRequestSchema>;

/** Every refusal of Throw's says why: as text, or as the validator's issues. */
const refusal = z.object({ error: z.union([z.string(), z.looseObject({})]) });

function isRefusal(response: Response, body: string) {
  if (!mayBeOwnAnswer(response)) return false;
  try {
    return refusal.safeParse(JSON.parse(body)).success;
  } catch {
    return false;
  }
}

async function apiResponse(path: string, init: RequestInit, send = compatibleFetch) {
  const token = getAuthToken();
  const response = await send(`${getServerUrl()}/api${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  return requireOk(response, token);
}

/** Rejects with why the server, or something in front of it, turned down what went with `token`. */
async function requireOk(response: Response, token: string | null) {
  if (!response.ok) {
    const stale = response.status === 401 && token !== getAuthToken();
    const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '', 10);
    const body = await response.text();
    throw new ApiError(
      response.status,
      body,
      stale,
      Number.isNaN(retryAfter) ? undefined : retryAfter,
      isRefusal(response, body),
    );
  }
  return response;
}

/** `signal`, which also ends a request that gets no answer. */
function withTimeout(signal: AbortSignal, ms = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TypeError('No answer')), ms);
  const abort = () => {
    clearTimeout(timer);
    controller.abort(signal.reason);
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

async function request<T>(path: string, init: RequestInit, send?: typeof fetch): Promise<T> {
  const response = await apiResponse(path, init, send);
  return response.json() as Promise<T>;
}

/** Another account signed in on this device, which push registers for as well (ADR 0016). */
const asAccount = (token: string | undefined) =>
  token ? { Authorization: `Bearer ${token}` } : undefined;

/** Reminder and push routes exist only on a server that says it keeps reminders (ADR 0021). */
async function reminderRequest<T>(
  path: string,
  init: RequestInit,
  send?: typeof fetch,
): Promise<T> {
  await ensureRemindersSupport();
  return request<T>(path, init, send);
}

async function notificationRequest<T>(path: string, init: RequestInit): Promise<T> {
  await ensureNotificationsSupport();
  return request<T>(path, init);
}

/** The body of a request, with the signal that can end it if it is a change that may be given up. */
function bodyOf(body: object, signalFor?: SignalFor) {
  const json = JSON.stringify(body);
  return { body: json, signal: signalFor?.(new Blob([json]).size) };
}

async function writeWithCapability<T>(
  path: string,
  method: string,
  body: object,
  ensureSupport?: (force?: boolean) => Promise<void>,
  force = false,
  signalFor?: SignalFor,
) {
  await ensureSupport?.(force);
  try {
    return await request<T>(path, { method, ...bodyOf(body, signalFor) });
  } catch (error) {
    // A server downgraded since bootstrap can reject the new field with a validation error.
    if (error instanceof ApiError && error.status === 400) await ensureSupport?.(true);
    throw error;
  }
}

// Version discovery remains available while the protocol gate pauses data requests.
async function bootstrap<T>(path: string): Promise<T> {
  const headers = new Headers({ Authorization: `Bearer ${getAuthToken() ?? ''}` });
  const response = await fetch(`${getServerUrl()}/api${path}`, {
    cache: 'no-store',
    credentials: credentialsFor(headers),
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new ApiError(response.status, await response.text());
  return response.json() as Promise<T>;
}

/**
 * The changes that take a `signalFor` may be given up when they get no answer, and sent again: a copy
 * that the server gets late changes nothing, also after a newer change (`lib/unanswered.ts`).
 */
export const api = {
  /** A heartbeat for a draft being typed in a task; see `lib/typingHeartbeat.ts`. */
  taskTyping: (taskId: string) =>
    apiResponse(`/tasks/${taskId}/typing`, {
      method: 'POST',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    }),
  mcpTokens: (signal?: AbortSignal) =>
    request<unknown>('/mcp-tokens', { cache: 'no-store', signal }).then(
      mcpTokensResponseSchema.parse,
    ),
  mentionables: (workspaceId: string, signal?: AbortSignal) =>
    request<unknown>(`/workspaces/${workspaceId}/mentionables`, {
      cache: 'no-store',
      signal,
    }).then(mentionablesResponseSchema.parse),
  createMcpToken: (body: CreateMcpToken) =>
    request<unknown>('/mcp-tokens', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(createMcpTokenResponseSchema.parse),
  /** Renames a token, or changes the agents it acts as (THR-237). */
  updateMcpToken: (id: string, body: UpdateMcpToken) =>
    request<unknown>(`/mcp-tokens/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(mcpTokenSchema.parse),
  revokeMcpToken: (id: string) =>
    apiResponse(`/mcp-tokens/${id}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }),
  // The request is bound to this browser by a cookie on its own path (ADR 0014), which a
  // same-origin request carries beside the account's token.
  oauthRequest: (id: string, signal?: AbortSignal) =>
    request<unknown>(`/mcp-oauth/requests/${id}`, { cache: 'no-store', signal }).then(
      oauthConsentSchema.parse,
    ),
  approveOauthRequest: (id: string, body: OauthApproval) =>
    request<unknown>(`/mcp-oauth/requests/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(oauthCallbackSchema.parse),
  denyOauthRequest: (id: string) =>
    request<unknown>(`/mcp-oauth/requests/${id}/deny`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
    }).then(oauthCallbackSchema.parse),
  oauthGrants: (signal?: AbortSignal) =>
    request<unknown>('/mcp-oauth/grants', { cache: 'no-store', signal }).then(
      oauthGrantsSchema.parse,
    ),
  /** The person's agents in a workspace (THR-201). An older server answers 404. */
  agents: (workspaceId: string, signal?: AbortSignal) =>
    request<unknown>(`/agents?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cache: 'no-store',
      signal,
    }).then(agentsResponseSchema.parse),
  createAgent: (body: CreateAgent) =>
    request<unknown>('/agents', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(agentSchema.parse),
  updateAgent: (id: string, body: UpdateAgent) =>
    request<unknown>(`/agents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(agentSchema.parse),
  deleteAgent: (id: string) =>
    apiResponse(`/agents/${id}`, { method: 'DELETE', signal: AbortSignal.timeout(20_000) }),
  mergeAgent: (id: string, intoId: string) =>
    request<unknown>(`/agents/${id}/merge`, {
      method: 'POST',
      body: JSON.stringify({ intoId }),
      signal: AbortSignal.timeout(20_000),
    }).then(agentSchema.parse),
  /** Moves a token or app to the agent; answers with the workspace's agents after the move. */
  moveAgentConnection: (agentId: string, tokenId: string) =>
    request<unknown>(`/agents/${agentId}/connections/${tokenId}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(20_000),
    }).then(agentsResponseSchema.parse),
  /** Changes the agents an app acts as (THR-237); a server without shared tokens answers 404. */
  updateOauthGrant: (id: string, body: UpdateOauthGrant) =>
    apiResponse(`/mcp-oauth/grants/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }),
  revokeOauthGrant: (id: string) =>
    apiResponse(`/mcp-oauth/grants/${id}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }),
  /** Quiet mode for the user's webhooks in a workspace (ADR 0015). An older server answers 404. */
  webhookQuietMode: (workspaceId: string, signal?: AbortSignal) =>
    request<unknown>(`/webhooks/quiet-mode?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cache: 'no-store',
      signal,
    }).then(webhookQuietModeSchema.parse),
  /** What the user's webhooks there have waiting to send (THR-253). An older server answers 404. */
  webhookQueued: (workspaceId: string, signal?: AbortSignal) =>
    request<unknown>(`/webhooks/quiet-mode/queued?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cache: 'no-store',
      signal,
    }).then(webhookQueuedSchema.parse),
  setWebhookQuietMode: (body: SetWebhookQuietMode) =>
    request<unknown>('/webhooks/quiet-mode', {
      method: 'PUT',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(webhookQuietModeSchema.parse),
  webhooks: (signal?: AbortSignal) =>
    request<unknown>('/webhooks', { cache: 'no-store', signal }).then(webhooksResponseSchema.parse),
  createWebhook: (body: CreateWebhook) =>
    request<unknown>('/webhooks', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(webhookSecretResponseSchema.parse),
  updateWebhook: (id: string, body: UpdateWebhook) =>
    request<unknown>(`/webhooks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(webhookResponseSchema.parse),
  deleteWebhook: (id: string) =>
    apiResponse(`/webhooks/${id}`, { method: 'DELETE', signal: AbortSignal.timeout(20_000) }),
  rotateWebhookSecret: (id: string) =>
    request<unknown>(`/webhooks/${id}/secret`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
    }).then(webhookSecretResponseSchema.parse),
  // The server waits up to ten seconds for the receiver.
  testWebhook: (id: string) =>
    request<unknown>(`/webhooks/${id}/test`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
    }).then(webhookTestResponseSchema.parse),
  githubConnection: (projectId: string, signal?: AbortSignal) =>
    request<unknown>(`/integrations/github/projects/${projectId}`, {
      cache: 'no-store',
      signal,
    }).then(githubConnectionResponseSchema.parse),
  createGithubConnection: (projectId: string, body: CreateGithubConnection) =>
    request<unknown>(`/integrations/github/projects/${projectId}`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectResponseSchema.parse),
  updateGithubConnection: (projectId: string, body: UpdateGithubConnection) =>
    request<unknown>(`/integrations/github/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectionResponseSchema.parse),
  deleteGithubConnection: (projectId: string) =>
    apiResponse(`/integrations/github/projects/${projectId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }),
  rotateGithubSecret: (projectId: string) =>
    request<unknown>(`/integrations/github/projects/${projectId}/secret`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectionSecretResponseSchema.parse),
  rotateGithubUrl: (projectId: string) =>
    request<unknown>(`/integrations/github/projects/${projectId}/url`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectionResponseSchema.parse),
  // The server reads GitHub for up to a minute before it writes. Without a connection, the
  // repository the project followed first.
  backfillGithub: (projectId: string, connectionId?: string) =>
    request<unknown>(
      `/integrations/github/projects/${projectId}${connectionId ? `/connections/${connectionId}` : ''}/backfill`,
      { method: 'POST', signal: AbortSignal.timeout(120_000) },
    ).then(githubBackfillResultSchema.parse),
  // A project follows any of its workspace's repositories (ADR 0017, THR-233).
  bindGithubRepository: (projectId: string, connectionId: string) =>
    request<unknown>(`/integrations/github/projects/${projectId}/connections/${connectionId}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectionResponseSchema.parse),
  unbindGithubRepository: (projectId: string, connectionId: string) =>
    request<unknown>(`/integrations/github/projects/${projectId}/connections/${connectionId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }).then(githubConnectionResponseSchema.parse),
  updateGithubStatusRules: (projectId: string, rules: Partial<GithubStatusRules>) =>
    request<unknown>(`/integrations/github/projects/${projectId}/status-rules`, {
      method: 'PATCH',
      body: JSON.stringify(rules),
      signal: AbortSignal.timeout(20_000),
    }).then(githubStatusRulesResponseSchema.parse),
  githubRepositories: (workspaceId: string, signal?: AbortSignal) =>
    request<unknown>(`/integrations/github/workspaces/${workspaceId}/connections`, {
      cache: 'no-store',
      signal,
    }).then(githubRepositoryConnectionsResponseSchema.parse),
  createGithubRepository: (workspaceId: string, body: CreateGithubRepositoryConnection) =>
    request<unknown>(`/integrations/github/workspaces/${workspaceId}/connections`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(githubRepositoryConnectionSecretResponseSchema.parse),
  updateGithubRepository: (
    workspaceId: string,
    connectionId: string,
    body: UpdateGithubRepositoryConnection,
  ) =>
    request<unknown>(`/integrations/github/workspaces/${workspaceId}/connections/${connectionId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(githubRepositoryConnectionResponseSchema.parse),
  deleteGithubRepository: (workspaceId: string, connectionId: string) =>
    apiResponse(`/integrations/github/workspaces/${workspaceId}/connections/${connectionId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }),
  rotateGithubRepositorySecret: (workspaceId: string, connectionId: string) =>
    request<unknown>(
      `/integrations/github/workspaces/${workspaceId}/connections/${connectionId}/secret`,
      { method: 'POST', signal: AbortSignal.timeout(20_000) },
    ).then(githubRepositoryConnectionSecretResponseSchema.parse),
  rotateGithubRepositoryUrl: (workspaceId: string, connectionId: string) =>
    request<unknown>(
      `/integrations/github/workspaces/${workspaceId}/connections/${connectionId}/url`,
      { method: 'POST', signal: AbortSignal.timeout(20_000) },
    ).then(githubRepositoryConnectionResponseSchema.parse),
  // A task's pull request and issue links (ADR 0017): online only, since a link needs the
  // connection the server holds. The new row arrives through the links shape.
  linkGithub: (taskId: string, body: LinkGithubRequest) =>
    request<unknown>(`/integrations/github/tasks/${taskId}/links`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(txidResponseSchema.parse),
  /**
   * Pull requests and issues GitHub offers to link (THR-175). A server older than it answers
   * 404, as does a project the account cannot reach.
   */
  githubItems: (projectId: string, query: GithubItemsQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query))
      if (value !== undefined) params.set(name, String(value));
    const search = params.size ? `?${params}` : '';
    return request<unknown>(`/integrations/github/projects/${projectId}/items${search}`, {
      cache: 'no-store',
      signal,
    }).then(githubItemsResponseSchema.parse);
  },
  unlinkGithub: (taskId: string, linkId: string) =>
    request<unknown>(`/integrations/github/tasks/${taskId}/links/${linkId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }).then(txidResponseSchema.parse),
  githubReleases: async (projectId: string) => {
    await ensureGithubReleasesSupport();
    return request<unknown>(`/integrations/github/projects/${projectId}/releases`, {}).then(
      githubReleasesResponseSchema.parse,
    );
  },
  createGithubRelease: async (projectId: string, body: CreateGithubRelease) => {
    await ensureGithubReleasesSupport();
    return request<unknown>(`/integrations/github/projects/${projectId}/releases`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    }).then(githubReleaseWriteSchema.parse);
  },
  setGithubReleaseBinding: async (
    projectId: string,
    releaseId: string,
    taskId: string,
    bound: boolean,
  ) => {
    await ensureGithubReleasesSupport();
    return request<unknown>(
      `/integrations/github/projects/${projectId}/releases/${releaseId}/tasks/${taskId}`,
      { method: bound ? 'PUT' : 'DELETE', signal: AbortSignal.timeout(20000) },
    ).then(releaseBindingResponseSchema.parse);
  },
  versionInfo: () => bootstrap<VersionInfo>('/updates'),
  releases: () => bootstrap<ReleasesResponse>('/updates/releases'),
  createWorkspace: (body: CreateWorkspace) =>
    request<TxidResponse>('/workspaces', { method: 'POST', body: JSON.stringify(body) }),
  updateWorkspace: (id: string, body: UpdateWorkspace) =>
    writeWithCapability<TxidResponse>(
      `/workspaces/${id}`,
      'PATCH',
      body,
      body.instructions !== undefined ? ensureInstructionsSupport : undefined,
    ),
  deleteWorkspace: (id: string, signalFor?: SignalFor) =>
    request<TxidResponse>(`/workspaces/${id}`, { method: 'DELETE', signal: signalFor?.(0) }),
  createProject: (body: CreateProject) =>
    request<TxidResponse>('/projects', { method: 'POST', body: JSON.stringify(body) }),
  updateProject: (id: string, body: UpdateProject) =>
    writeWithCapability<TxidResponse>(
      `/projects/${id}`,
      'PATCH',
      body,
      body.instructions !== undefined ? ensureInstructionsSupport : undefined,
    ),
  purgeProject: (id: string) => request<TxidResponse>(`/projects/${id}`, { method: 'DELETE' }),
  /** Online only: the image is checked and stored by the server (THR-189). */
  setProjectIcon: (id: string, body: SetProjectIcon) =>
    writeWithCapability<TxidResponse>(
      `/projects/${id}/icon`,
      'PUT',
      body,
      ensureCustomProjectIconsSupport,
    ),
  /** A hint: asks the server to preview links in text not yet saved (ADR 0020). */
  requestLinkPreviews: (body: RequestLinkPreviews) =>
    writeWithCapability<{ queued: string[] }>(
      '/link-previews',
      'POST',
      body,
      ensureLinkPreviewsSupport,
    ),
  /** Online only: asks the server to fetch a link's preview again (ADR 0020). */
  refreshLinkPreview: (body: RefreshLinkPreview) =>
    writeWithCapability<TxidResponse>(
      '/link-previews/refresh',
      'POST',
      body,
      ensureLinkPreviewsSupport,
    ),
  createStatus: (body: CreateStatus) =>
    writeWithCapability<TxidResponse>(
      '/statuses',
      'POST',
      body,
      body.color !== undefined ? ensureStatusColorSupport : undefined,
      // Older servers silently discard unknown create fields, so get a fresh capability.
      true,
    ),
  updateStatus: (id: string, body: UpdateStatus) =>
    writeWithCapability<TxidResponse>(
      `/statuses/${id}`,
      'PATCH',
      body,
      body.color !== undefined ? ensureStatusColorSupport : undefined,
    ),
  deleteStatus: (id: string) => request<TxidResponse>(`/statuses/${id}`, { method: 'DELETE' }),
  createTag: (body: CreateTag) =>
    request<TagWriteResponse>('/tags', { method: 'POST', body: JSON.stringify(body) }),
  updateTag: (id: string, body: UpdateTag) =>
    request<TagWriteResponse>(`/tags/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteTag: (id: string, signalFor?: SignalFor) =>
    request<TagWriteResponse>(`/tags/${id}`, { method: 'DELETE', signal: signalFor?.(0) }),
  createTask: (body: CreateTask) =>
    writeWithCapability<TagWriteResponse>(
      '/tasks',
      'POST',
      body,
      body.size !== undefined ? ensureTaskSizeSupport : undefined,
    ),
  updateTask: (id: string, body: UpdateTask, signalFor?: SignalFor) =>
    writeWithCapability<UpdateTaskResponse>(
      `/tasks/${id}`,
      'PATCH',
      body,
      body.changes.size !== undefined ? ensureTaskSizeSupport : undefined,
      false,
      signalFor,
    ),
  purgeTask: (id: string) => request<TxidResponse>(`/tasks/${id}`, { method: 'DELETE' }),
  createTaskRelation: (body: CreateTaskRelation) =>
    request<TxidResponse>('/task-relations', { method: 'POST', body: JSON.stringify(body) }),
  deleteTaskRelation: (id: string, signalFor?: SignalFor) =>
    request<TxidResponse>(`/task-relations/${id}`, { method: 'DELETE', signal: signalFor?.(0) }),
  createComment: (body: CreateComment) =>
    writeWithCapability<TxidResponse>(
      '/comments',
      'POST',
      body,
      body.replyToId ? ensureCommentRepliesSupport : undefined,
    ),
  updateComment: (id: string, body: UpdateComment) =>
    request<TxidResponse>(`/comments/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteComment: (id: string, signalFor?: SignalFor) =>
    request<TxidResponse>(`/comments/${id}`, { method: 'DELETE', signal: signalFor?.(0) }),
  addCommentReaction: (body: CreateCommentReaction) =>
    writeWithCapability<TxidResponse>(
      '/comment-reactions',
      'POST',
      body,
      ensureCommentReactionsSupport,
    ),
  /** Tasks' comments read up to a time; each task keeps the later of its own and the sent one. */
  async markCommentReads(body: MarkCommentReads, signalFor?: SignalFor) {
    await ensureCommentReadsSupport();
    try {
      return await request<TxidResponse>('/comment-reads', {
        method: 'POST',
        ...bodyOf(body, signalFor),
      });
    } catch (error) {
      // An unreachable task is skipped. A missing route can mean the server was downgraded.
      if (error instanceof ApiError && error.status === 404) await ensureCommentReadsSupport(true);
      throw error;
    }
  },
  /**
   * Marks tasks' notifications read through times, or catches up a workspace or project
   * through a cutoff (ADR 0023). Replays only ever move a read forward.
   */
  async markNotificationsRead(body: MarkNotificationsRead, signalFor?: SignalFor) {
    await ensureNotificationsSupport();
    try {
      return await request<TxidResponse>('/notifications/read', {
        method: 'POST',
        ...bodyOf(body, signalFor),
      });
    } catch (error) {
      // A workspace the user left is a 404, and so is a server downgraded since bootstrap.
      if (error instanceof ApiError && error.status === 404) await ensureNotificationsSupport(true);
      throw error;
    }
  },
  notificationSettings: () =>
    notificationRequest<unknown>('/notifications/settings', {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    }).then(notificationSettingsResponseSchema.parse),
  updateNotificationSettings: (body: UpdateNotificationSettings) =>
    notificationRequest<unknown>('/notifications/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(notificationSettingsResponseSchema.parse),
  muteProjectNotifications: (projectId: string, muted: boolean) =>
    notificationRequest<unknown>(`/notifications/muted-projects/${projectId}`, {
      method: muted ? 'PUT' : 'DELETE',
      signal: AbortSignal.timeout(20_000),
    }).then(notificationSettingsResponseSchema.parse),
  /** A reminder is saved whole, so replaying an insert or an update is the same request. */
  saveReminder: (taskId: string, body: SaveReminder) =>
    writeWithCapability<TxidResponse>(`/reminders/${taskId}`, 'PUT', body, ensureRemindersSupport),
  deleteReminder: (taskId: string) =>
    reminderRequest<TxidResponse>(`/reminders/${taskId}`, { method: 'DELETE' }),
  reportTimeZone: (body: ReportTimeZone) =>
    reminderRequest<{ timeZone: string }>('/reminders/time-zone', {
      method: 'PUT',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }),
  reminderSettings: () =>
    reminderRequest<unknown>('/reminders/settings', {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    }).then(reminderSettingsSchema.parse),
  saveReminderSettings: (body: SaveReminderSettings) =>
    reminderRequest<{ ok: true }>('/reminders/settings', {
      method: 'PUT',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }),
  pushKey: () =>
    reminderRequest<unknown>('/push/key', {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    }).then(pushKeySchema.parse),
  /** `token` saves it for another account signed in here, too. */
  savePushSubscription: (subscription: PushSubscriptionInput, token?: string) =>
    reminderRequest<{ ok: true }>('/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify(subscription),
      headers: asAccount(token),
      signal: AbortSignal.timeout(20_000),
    }),
  deletePushSubscription: (endpoint: string, token?: string, signal?: AbortSignal) =>
    reminderRequest<{ ok: true }>(
      '/push/subscriptions',
      {
        method: 'DELETE',
        body: JSON.stringify({ endpoint }),
        headers: asAccount(token),
        signal: signal ?? AbortSignal.timeout(20_000),
      },
      unheldFetch,
    ),
  testPush: (endpoint: string) =>
    reminderRequest<unknown>('/push/test', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
      signal: AbortSignal.timeout(30_000),
    }).then(testPushResponseSchema.parse),
  createAttachment: (body: CreateAttachment, signal: AbortSignal) =>
    request<unknown>('/attachments', {
      method: 'POST',
      body: JSON.stringify(body),
      signal: withTimeout(signal),
    }).then(attachmentWriteSchema.parse),
  /** Sends a file's bytes. `onProgress` is told how many have left. */
  uploadAttachment: async (
    id: string,
    file: Blob,
    { signal, onProgress }: { signal: AbortSignal; onProgress: (sent: number) => void },
  ) => {
    await ensureCompatible();
    // This kind of request cannot leave out the browser's cookie, which can be another account's
    // session, so without this page's own token it is not sent (see `credentialsFor`).
    const token = getAuthToken();
    if (!token) throw new ApiError(401, 'Signed out');
    refuseHeld();
    const headers = {
      ...protocolHeaders,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
    };
    const response = await uploadFetch(`${getServerUrl()}/api/attachments/${id}/content`, {
      method: 'PUT',
      headers,
      body: file,
      signal,
      onProgress,
    });
    await observeSignedOut(response, new Headers(headers), signal);
    await observeProtocolResponse(response);
    return attachmentWriteSchema.parse(await (await requireOk(response, token)).json());
  },
  // A row came from a server that has these routes. One without them, as after a downgrade, holds
  // the change back rather than have it dropped.
  renameAttachment: async (id: string, body: UpdateAttachment, signal?: AbortSignal) => {
    await ensureAttachmentSyncSupport();
    return request<TxidResponse>(`/attachments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      signal: signal && withTimeout(signal),
    });
  },
  removeAttachment: async (id: string, signal?: AbortSignal) => {
    await ensureAttachmentSyncSupport();
    return request<TxidResponse>(`/attachments/${id}`, {
      method: 'DELETE',
      signal: signal && withTimeout(signal),
    });
  },
  /** What the workspace can attach now. */
  attachmentLimits: (workspaceId: string) =>
    request<unknown>(`/attachments/limits?workspaceId=${workspaceId}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    }).then(attachmentLimitsSchema.parse),
  /** Links to read files with, for those that the user can read now. */
  attachmentLinks: (ids: string[]) =>
    request<unknown>(
      '/attachments/access',
      {
        method: 'POST',
        body: JSON.stringify({ ids }),
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      },
      unheldFetch,
    ).then(attachmentAccessSchema.parse),
  removeCommentReaction: async (id: string, signalFor?: SignalFor) => {
    await ensureCommentReactionsSupport();
    return request<TxidResponse>(`/comment-reactions/${id}`, {
      method: 'DELETE',
      signal: signalFor?.(0),
    });
  },
};
