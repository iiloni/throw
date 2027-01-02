import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  type CompatibilityIssue,
  compatibilitySchema,
  protocolCompatibility,
  protocolErrorSchema,
} from '@throw/shared';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { getAuthToken } from './auth';
import { catchUp } from './catchUp';
import { getServerUrl } from './serverUrl';
import { answeredAtOnce } from './shapeAtOnce';
import { tryAgainSoon } from './shapeRetry';
import { refuseHeld } from './signOutMark';
import { readPreference, writePreference } from './storage';
import { createStore } from './store';
import {
  getSyncStatus,
  hasWriteToSend,
  subscribeToSyncStatus,
  updateSyncStatus,
} from './syncStatus';

export class CompatibilityError extends Error {
  constructor(readonly issue: CompatibilityIssue) {
    super(issue === 'client-too-old' ? 'Waiting for an app update' : 'Waiting for a server update');
  }
}

/** The server, or something in front of it, answered the check with an error. */
class CheckError extends Error {
  constructor(readonly response: Response) {
    super('Could not check API compatibility');
  }
}

function serverCapability(preference: string) {
  const prefix = `throw-${preference}-support:`;
  const storageKey = (server: string) => prefix + server;
  const schema = z.boolean();
  const store = createStore<{ server: string; supported: boolean } | null>(null);

  const supported = () => {
    const server = getServerUrl();
    const current = store.get();
    return current?.server === server
      ? current.supported
      : readPreference(storageKey(server), schema, false);
  };

  return {
    isSupported: supported,
    useSupport: () => useSyncExternalStore(store.subscribe, supported),
    /** Whether the server has said so either way. Until then it counts as not supported. */
    isKnown: () => supported() || store.get()?.server === getServerUrl(),
    subscribe: store.subscribe,
    readStorage(key: string | null) {
      if (!key?.startsWith(prefix)) return;
      const server = getServerUrl();
      if (key === storageKey(server)) {
        store.set({ server, supported: readPreference(key, schema, false) });
      }
    },
    remember(server: string, supported: boolean) {
      store.set({ server, supported });
      const key = storageKey(server);
      if (readPreference(key, schema, false) === supported) return;
      try {
        writePreference(key, supported);
      } catch {
        // The live server response still applies when the offline cache cannot be written.
      }
    },
    async ensureSupport(force = false) {
      await checkCompatibility(force);
      if (!supported()) throw new CompatibilityError('server-too-old');
    },
    /** Holds a shape back until a live bootstrap response says the server has it. */
    async waitForSupport(signal?: AbortSignal | null) {
      await checkCompatibility();
      await waitForSync(supported, signal, store.subscribe);
    },
  };
}

// Only a live bootstrap response can enable the optional remote shape. SQLite opens independently.
const githubLinksServer = createStore<string | null>(null);
const githubReleasesServer = createStore<string | null>(null);
const taskSize = serverCapability('task-size');
const statusColor = serverCapability('status-color');
const workflowInstructions = serverCapability('workflow-instructions');
const mcpInstructionWrites = serverCapability('mcp-instruction-writes');
const mcpSettingWrites = serverCapability('mcp-setting-writes');
const commentReactions = serverCapability('comment-reactions');
const customProjectIcons = serverCapability('custom-project-icons');
const commentReplies = serverCapability('comment-replies');
const agentAccess = serverCapability('agent-access');
const multiAgentTokens = serverCapability('multi-agent-tokens');
const linkPreviews = serverCapability('link-previews');
const reminders = serverCapability('reminders');
const commentReads = serverCapability('comment-reads');
const notifications = serverCapability('notifications');
const attachments = serverCapability('attachments');
const attachmentSync = serverCapability('attachment-sync');

// A capability saved by one tab also updates the other tabs' live values.
window.addEventListener('storage', ({ key }) => {
  taskSize.readStorage(key);
  statusColor.readStorage(key);
  workflowInstructions.readStorage(key);
  mcpInstructionWrites.readStorage(key);
  mcpSettingWrites.readStorage(key);
  commentReactions.readStorage(key);
  customProjectIcons.readStorage(key);
  commentReplies.readStorage(key);
  agentAccess.readStorage(key);
  multiAgentTokens.readStorage(key);
  linkPreviews.readStorage(key);
  reminders.readStorage(key);
  commentReads.readStorage(key);
  notifications.readStorage(key);
  attachments.readStorage(key);
  attachmentSync.readStorage(key);
});

export const useTaskSizeSupport = taskSize.useSupport;
export const ensureTaskSizeSupport = taskSize.ensureSupport;
export const useStatusColorSupport = statusColor.useSupport;
export const ensureStatusColorSupport = statusColor.ensureSupport;
export const useInstructionsSupport = workflowInstructions.useSupport;
export const useMcpInstructionWritesSupport = mcpInstructionWrites.useSupport;
/** Agents edit webhooks' filters and their own looks (THR-332): an older server has no such tools. */
export const useMcpSettingWritesSupport = mcpSettingWrites.useSupport;
export const ensureInstructionsSupport = workflowInstructions.ensureSupport;
/** Reactions show only where the server keeps them (ADR 0003); an older one hides them. */
export const useCommentReactionsSupport = commentReactions.useSupport;
export const ensureCommentReactionsSupport = commentReactions.ensureSupport;
export const waitForCommentReactions = commentReactions.waitForSupport;
/** Uploaded project icons: an older server shows bundled icons only and has no icons shape. */
export const useCustomProjectIconsSupport = customProjectIcons.useSupport;
export const ensureCustomProjectIconsSupport = customProjectIcons.ensureSupport;
export const waitForCustomProjectIcons = customProjectIcons.waitForSupport;
/** Replies and the mention list: an older server refuses a reply's target and has no list. */
export const useCommentRepliesSupport = commentReplies.useSupport;
export const ensureCommentRepliesSupport = commentReplies.ensureSupport;
/** Agents' access tiers and projects: an older server refuses them and grants every agent all. */
export const useAgentAccessSupport = agentAccess.useSupport;
export const ensureAgentAccessSupport = agentAccess.ensureSupport;
/**
 * Tokens and apps shared by several agents (THR-237): an older server refuses their fields and
 * pins every token to one agent, so the scope choice and its editing stay hidden.
 */
export const useMultiAgentTokensSupport = multiAgentTokens.useSupport;
export const ensureMultiAgentTokensSupport = multiAgentTokens.ensureSupport;
/** Link previews (ADR 0020): an older server has no previews shape, so links show bare. */
export const useLinkPreviewsSupport = linkPreviews.useSupport;
export const ensureLinkPreviewsSupport = linkPreviews.ensureSupport;
export const waitForLinkPreviews = linkPreviews.waitForSupport;
/**
 * Personal reminders and Web Push (ADR 0021): an older server has neither the shape nor the
 * routes, so the controls stay hidden and queued reminder writes wait for one that does.
 */
export const useRemindersSupport = reminders.useSupport;
export const ensureRemindersSupport = reminders.ensureSupport;
export const waitForReminders = reminders.waitForSupport;
/** Whether the server last said it keeps reminders, for code outside React. */
export const remindersSupported = reminders.isSupported;
/**
 * Comment read state kept per account (THR-240): an older server has neither the shape nor the
 * route, so each device keeps reading only its own record (`lib/commentsSeen.ts`).
 */
export const useCommentReadsSupport = commentReads.useSupport;
export const ensureCommentReadsSupport = commentReads.ensureSupport;
export const waitForCommentReads = commentReads.waitForSupport;
export const commentReadsSupported = commentReads.isSupported;
/**
 * Activity notifications (ADR 0023): an older server has neither the shape nor the routes, so
 * the settings stay hidden and queued reads wait for one that does.
 */
export const useNotificationsSupport = notifications.useSupport;
export const ensureNotificationsSupport = notifications.ensureSupport;
export const waitForNotifications = notifications.waitForSupport;
export const notificationsSupported = notifications.isSupported;
/**
 * Whether the server takes files now (ADR 0025). One that keeps them can say no, until its operator
 * gives it somewhere to put them; new files wait on the device meanwhile.
 */
export function useAttachmentsSupport() {
  const takesFiles = attachments.useSupport();
  const syncsThem = attachmentSync.useSupport();
  return takesFiles && syncsThem;
}
export const attachmentsSupported = () => attachments.isSupported() && attachmentSync.isSupported();
/**
 * Whether the server has said that it takes no files. Not the opposite of `attachmentsSupported`: a
 * device that has just signed in has not asked yet, and must not drop files for that.
 */
export const attachmentsRefused = () => attachmentSync.isKnown() && !attachmentsSupported();
export function useAttachmentsRefused() {
  attachments.useSupport();
  // Of the same answer, this one is remembered last.
  return useSyncExternalStore(attachmentSync.subscribe, attachmentsRefused);
}
/** The rows of files, which a server has whether or not it takes new ones. */
export const ensureAttachmentSyncSupport = attachmentSync.ensureSupport;
export const waitForAttachmentSync = attachmentSync.waitForSupport;
export const attachmentSyncSupported = attachmentSync.isSupported;

/**
 * Whether the server marks its answers, going by whether that of the last check arrived marked. A
 * server from before the mark does not, and a proxy may take it off.
 */
let marksAnswers = false;

/** Whether Throw's server may have given this answer, rather than something in front of it. */
export function mayBeOwnAnswer(response: Response) {
  return !marksAnswers || response.headers.has(API_PROTOCOL_HEADER);
}

let checkedUntil = 0;
let checking: Promise<void> | null = null;
/** The last check got no answer it could use. */
let unreachable = false;
/**
 * The tables whose last request failed, by path, unless the server has come back since. With each, how
 * many changes had left when it got through after that, if this came too soon to be told of.
 */
const awayTables = new Map<string, number | undefined>();
/**
 * The least between two returns that tables tell of, and between two that the check does. A change
 * that cannot get through would otherwise be sent again each time that a server which comes and goes
 * is back, or that one of the many tables loses a request.
 */
const RETURNS_APART_MS = 30_000;
/** When each last told of one while changes waited. Without any, nothing was sent again. */
let tableReturnedAt = Number.NEGATIVE_INFINITY;
let checkReturnedAt = Number.NEGATIVE_INFINITY;
/** Tells of a return by the check that came too soon after the last. */
let heldBack: ReturnType<typeof setTimeout> | undefined;
/** The same for a return that a table told of too soon. */
let tableHeldBack: ReturnType<typeof setTimeout> | undefined;
/** When each table last got through after a failure, by path, since the outbox last went on. */
const gotThroughAt = new Map<string, number>();
/** The requests that may change something and have left, past the check before them. */
let writesSent = 0;
/** How many of them had left when the server was last back, as far as that has been told of. */
let sentBeforeBack = 0;
const backListeners = new Set<() => void>();

/**
 * Calls `listener` once the server is back: it answers the check after it had not, or else a table
 * gets through that had failed, unless a change is blocked. One that synced all along says nothing
 * new, or it would keep saying so for as long as another fails.
 */
export function onServerBack(listener: () => void) {
  backListeners.add(listener);
  return () => void backListeners.delete(listener);
}

/**
 * Tells whether a change has left since, and whether it did before the server was last back. Also one
 * whose answer has begun to arrive or is there.
 */
export function watchWritesSent() {
  const before = writesSent;
  return { now: () => writesSent > before, beforeBack: () => sentBeforeBack > before };
}

/**
 * The outbox tries a change for the first time. That one has not been sent again yet, so it waits for
 * no time, and what came back before this is of no use to it. Not told as the change before it is done:
 * the server can come and go while that streams back, and an outbox that stops there needs a return
 * that was held back.
 */
export function noteFirstTry() {
  clearTimeout(heldBack);
  clearTimeout(tableHeldBack);
  gotThroughAt.clear();
  tableReturnedAt = checkReturnedAt = Number.NEGATIVE_INFINITY;
  countReturned();
}

/** Counts the tables that are back and yet to tell of it, which then have nothing left to tell. */
function countReturned() {
  for (const [table, sentBefore] of awayTables) {
    if (sentBefore === undefined) continue;
    sentBeforeBack = Math.max(sentBeforeBack, sentBefore);
    awayTables.delete(table);
  }
}

/**
 * A table that had failed gets through. The check can work while the database is away, so it does not
 * always tell. A blocked change was refused by something that answers, and tables that fail now and
 * then must not hurry it.
 */
function tableIsBack(table: string) {
  if (canTellOfReturn(table)) gotThroughAt.set(table, performance.now());
  if (getSyncStatus().blocked) awayTables.delete(table);
  if (!awayTables.has(table)) return;
  awayTables.set(table, awayTables.get(table) ?? writesSent);
  clearTimeout(tableHeldBack);
  const wait = tableReturnedAt + RETURNS_APART_MS - performance.now();
  if (wait <= 0) return tellOfTables();
  // Still counted as away, and told of once the time is over: its next request can be held for long.
  tableHeldBack = setTimeout(() => {
    // Unless the check has told of it meanwhile.
    const isUntold = [...awayTables.values()].some((sentBefore) => sentBefore !== undefined);
    if (isUntold && !unreachable && !getSyncStatus().blocked) tellOfTables();
  }, wait);
}

/** A table's request failed. A return from before that says nothing any more: the next one tells. */
function noteAway(table: string) {
  clearTimeout(tableHeldBack);
  awayTables.set(table, undefined);
}

function tellOfTables() {
  if (hasWriteToSend()) tableReturnedAt = performance.now();
  // It tells for the others that are back, and for the check.
  clearTimeout(heldBack);
  countReturned();
  awayTables.clear();
  serverIsBack();
}

/**
 * Whether the next answer to a table can tell of a return: its last request failed, and it has not just
 * been back. Otherwise one whose live requests alone fail would be asked for its rows over and over.
 * While a change is blocked no table tells.
 */
function canTellOfReturn(table: string) {
  if (getSyncStatus().blocked) return false;
  const at = gotThroughAt.get(table) ?? Number.NEGATIVE_INFINITY;
  return awayTables.has(table) && performance.now() >= at + RETURNS_APART_MS;
}

const answerListeners = new Set<() => void>();

/**
 * Calls `listener` each time the server gives a table's rows, or says that there are none. Unlike the
 * check, that takes its database, as a change does.
 */
export function onTableAnswer(listener: () => void) {
  answerListeners.add(listener);
  return () => void answerListeners.delete(listener);
}

/** The check works after it had not. It may never fail again, so one too soon is told of later. */
function checkIsBack() {
  clearTimeout(heldBack);
  sentBeforeBack = writesSent;
  const tell = () => {
    if (hasWriteToSend()) checkReturnedAt = performance.now();
    serverIsBack();
  };
  const wait = checkReturnedAt + RETURNS_APART_MS - performance.now();
  if (wait > 0) {
    // Until then a table that had failed can still tell. Away again, the next return does.
    heldBack = setTimeout(() => {
      if (unreachable) return;
      countReturned();
      tell();
    }, wait);
    return;
  }
  awayTables.clear();
  tell();
}

function serverIsBack() {
  for (const listener of backListeners) listener();
}

/** The bootstrap endpoint is stable and public, including when data requests are blocked. */
export function checkCompatibility(force = false): Promise<void> {
  if (!force && Date.now() < checkedUntil) return Promise.resolve();
  checking ??= (async () => {
    const server = getServerUrl();
    const response = await fetch(`${server}/api/compatibility`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    // Every Throw server has this route. Without it, this is a proxy whose server is restarting, or
    // something else. Nothing is sent, and it is asked again.
    if (!response.ok) throw new CheckError(response);
    const range = compatibilitySchema.safeParse(await response.json());
    // A malformed bootstrap response is retryable, never a Zod write-validation failure.
    if (!range.success) throw new Error('Could not verify API compatibility');
    marksAnswers = response.headers.has(API_PROTOCOL_HEADER);
    taskSize.remember(server, range.data.taskSize);
    statusColor.remember(server, range.data.statusColor);
    workflowInstructions.remember(server, range.data.workflowInstructions);
    mcpInstructionWrites.remember(server, range.data.mcpInstructionWrites);
    mcpSettingWrites.remember(server, range.data.mcpSettingWrites);
    commentReactions.remember(server, range.data.commentReactions);
    customProjectIcons.remember(server, range.data.customProjectIcons);
    commentReplies.remember(server, range.data.commentReplies);
    agentAccess.remember(server, range.data.agentAccess);
    multiAgentTokens.remember(server, range.data.multiAgentTokens);
    linkPreviews.remember(server, range.data.linkPreviews);
    reminders.remember(server, range.data.reminders);
    commentReads.remember(server, range.data.commentReads);
    notifications.remember(server, range.data.notifications);
    attachments.remember(server, range.data.attachments);
    attachmentSync.remember(server, range.data.attachmentSync);
    githubLinksServer.set(range.data.githubTaskLinks ? server : null);
    githubReleasesServer.set(range.data.githubReleases ? server : null);
    updateSyncStatus({
      incompatibility: protocolCompatibility(API_PROTOCOL_VERSION, range.data),
    });
    checkedUntil = Date.now() + 60_000;
    if (unreachable) {
      unreachable = false;
      tryAgainSoon();
      checkIsBack();
    }
  })()
    .catch((error: unknown) => {
      unreachable = true;
      throw error;
    })
    .finally(() => {
      checking = null;
    });
  return checking;
}

/**
 * Whether Throw's server answers now. Asked once something else has answered a change: a hotel's
 * sign-in page, or a proxy whose server restarts, answers this one too.
 */
export const isServerThere = () =>
  checkCompatibility(true).then(
    () => true,
    () => false,
  );

export async function ensureCompatible() {
  await checkCompatibility();
  const { incompatibility } = getSyncStatus();
  if (incompatibility) throw new CompatibilityError(incompatibility);
}

export const protocolHeaders = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };

/** Also handles a server upgrade between the bootstrap check and an actual request. */
export async function observeProtocolResponse(response: Response) {
  if (response.status !== 426) return;
  const error = protocolErrorSchema.safeParse(await response.clone().json());
  if (!error.success) throw new Error('Could not verify API compatibility');
  const issue = protocolCompatibility(API_PROTOCOL_VERSION, error.data.protocol);
  if (!issue) throw new Error('The server rejected a supported API protocol');
  updateSyncStatus({ incompatibility: issue });
  checkedUntil = Date.now() + 60_000;
  throw new CompatibilityError(issue);
}

/**
 * Whether a request went with a token this device has since replaced, as a password change
 * does: its 401 is about that old session, not the current one.
 */
function sentStaleToken(headers: Headers) {
  const sent = headers.get('authorization');
  const token = getAuthToken();
  return sent !== null && token !== null && sent !== `Bearer ${token}`;
}

function headersOf(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, key) => {
    headers.set(key, value);
  });
  return headers;
}

/**
 * The browser's session cookie is whichever account signed in last. An older server answers
 * for that one when a request has no token, as on a page whose account another tab signed out, so
 * such a request takes no cookies along. Beside a token they are harmless, and needed by MCP
 * consent (ADR 0014) and by a proxy with a sign-in of its own.
 */
export function credentialsFor(headers: Headers): RequestCredentials {
  return /^Bearer \S/.test(headers.get('Authorization') ?? '') ? 'same-origin' : 'omit';
}

/** Something in front of the server asked for a sign-in, so the request never reached it. */
class ProxySignInError extends TypeError {}

/** The sessions the server is being asked about, by the credential of each. */
const sessionQuestions = new Map<string | null, Promise<boolean>>();

/**
 * Whether the server says that a session has ended. It answers this question with a 200 either way,
 * so a proxy that puts a page of its own in place of the server's 401s lets the answer through.
 */
function hasSessionEnded(authorization: string | null) {
  let question = sessionQuestions.get(authorization);
  if (!question) {
    const headers = new Headers(authorization ? { Authorization: authorization } : undefined);
    question = fetch(`${getServerUrl()}/api/auth/get-session`, {
      cache: 'no-store',
      credentials: credentialsFor(headers),
      headers,
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (response) => response.ok && (await response.json()) === null)
      .catch(() => false)
      .finally(() => sessionQuestions.delete(authorization));
    sessionQuestions.set(authorization, question);
  }
  return question;
}

/** Settles as `question` does, or rejects once the request that waits for it is called off. */
function unlessAborted<T>(question: Promise<T>, signal?: AbortSignal | null) {
  if (!signal) return question;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    question.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Notices that the session a request went with has ended, by its 401. Something in front of the
 * server can answer one too, which says nothing about the session (ADR 0003): that rejects as
 * `fetch` does when the server cannot be reached. `signal` is the request's, which can be called off
 * while the server is asked.
 */
export async function observeSignedOut(
  response: Response,
  headers: Headers,
  signal?: AbortSignal | null,
) {
  if (response.status !== 401) return;
  const hasEnded = () => unlessAborted(hasSessionEnded(headers.get('authorization')), signal);
  if (!mayBeOwnAnswer(response) && !(await hasEnded())) {
    // The next request asks first whether the server is there.
    checkedUntil = 0;
    // Left unread, it could keep one of the browser's few connections to the server busy.
    await response.body?.cancel();
    throw new ProxySignInError('Something in front of the server asks for a sign-in');
  }
  if (!sentStaleToken(headers)) updateSyncStatus({ signedOut: true });
}

export const compatibleFetch: typeof fetch = (input, init) => gatedFetch(input, init, refuseHeld);

/**
 * Also while the account's changes are held: for what a sign-out itself has the server change, and
 * for a `POST` that only reads.
 */
export const unheldFetch: typeof fetch = (input, init) => gatedFetch(input, init);

/** `beforeChange` runs as a request that may change something is about to leave. */
async function gatedFetch(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
  beforeChange?: () => void,
) {
  await ensureCompatible();
  const headers = headersOf(input, init);
  headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION));
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (method !== 'GET') {
    // Only here: the check before this can take ten seconds.
    beforeChange?.();
    writesSent += 1;
  }
  const response = await fetch(input, { ...init, credentials: credentialsFor(headers), headers });
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  await observeSignedOut(response, headers, signal);
  // Something else answered, as a proxy does while the server restarts. The next request asks first
  // whether the server is there: if not, it is offline, and nothing blocks its changes.
  if (!response.ok && !mayBeOwnAnswer(response)) checkedUntil = 0;
  await observeProtocolResponse(response);
  return response;
}

/**
 * Each attempt carries the token this device holds when it is sent: Electric works its headers
 * out once per call, and a retry with a replaced token would only be refused again.
 */
function withCurrentToken(input: Parameters<typeof fetch>[0], init?: RequestInit): RequestInit {
  const headers = headersOf(input, init);
  const token = getAuthToken();
  if (token && headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
  return { ...init, headers };
}

function pause(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function waitForGithubLinks(signal?: AbortSignal | null) {
  await checkCompatibility();
  await waitForSync(
    () => githubLinksServer.get() === getServerUrl(),
    signal,
    githubLinksServer.subscribe,
  );
}

export async function ensureGithubReleasesSupport() {
  await checkCompatibility();
  if (githubReleasesServer.get() !== getServerUrl()) throw new CompatibilityError('server-too-old');
}
export async function waitForGithubReleases(signal?: AbortSignal | null) {
  await checkCompatibility();
  await waitForSync(
    () => githubReleasesServer.get() === getServerUrl(),
    signal,
    githubReleasesServer.subscribe,
  );
}

function waitForSync(
  ready: () => boolean,
  signal?: AbortSignal | null,
  subscribe = subscribeToSyncStatus,
) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else resolve();
    };
    const abort = () => finish();
    const unsubscribe = subscribe(() => {
      if (ready()) finish();
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (ready() || signal?.aborted) finish();
  });
}

/**
 * The tables that a proxy refused with a 401 and the server has not answered since, by path, and when
 * that was. The proxy can let the check through and nothing else, or some of the tables, so only a
 * table's own answer says that it can be reached again.
 */
const refusedTables = new Map<string, number>();
/**
 * How long one counts without being refused again. A stream asks far more often, unless it has stopped,
 * as when a server that was put back to an older version no longer has its table.
 */
const REFUSED_MS = 60_000;

/** Something in front of the server asks for a sign-in before it lets the table's requests through. */
function noteRefused(table: string) {
  refusedTables.set(table, performance.now());
  updateSyncStatus({ offline: true });
}

/** The server itself answered for this table, so no proxy refuses it any more. */
function noteLetThrough(table: string) {
  refusedTables.delete(table);
  for (const [other, refusedAt] of refusedTables)
    if (performance.now() - refusedAt > REFUSED_MS) refusedTables.delete(other);
}

/**
 * The server answers. While a proxy still refuses a table the app stays offline all the same, and a
 * write that is waiting says so itself once it is sent.
 */
function noteReached() {
  if (refusedTables.size === 0 && !hasWriteToSend()) updateSyncStatus({ offline: false });
}

/**
 * Rejects unless the server answers at all, which a shape request that failed does not say: it may
 * be Electric that is down, or one held connection that was dropped. Writes cannot say so either
 * while the one ahead of them waits for this stream to bring it back (`pushWrites`).
 */
async function reachServer(signal?: AbortSignal | null) {
  try {
    await checkCompatibility(true);
  } catch (error) {
    if (!signal?.aborted) updateSyncStatus({ offline: true });
    throw error;
  }
  noteReached();
}

/**
 * Answers a stream with the failed check when that says when to come back, as the server's own does
 * while it restores a backup. Electric's client then waits that long.
 */
export function heedingRetryAfter(fetchShape: typeof fetch): typeof fetch {
  return async (input, init) => {
    try {
      return await fetchShape(input, init);
    } catch (error) {
      if (!(error instanceof CheckError) || !error.response.headers.has('retry-after')) throw error;
      const { status } = error.response;
      if (status !== 429 && status < 500) throw error;
      // Its body is not needed, and other streams share it.
      return new Response(null, error.response);
    }
  };
}

/** An answer to a shape that Electric's client would end the stream for good over. */
export class ShapeRefusedError extends Error {
  constructor(readonly status: number) {
    super(`A shape was answered with ${status}`);
  }
}

/** What Electric's client handles without giving up: a new log (409), and what it tries again. */
const recoverable = (status: number) => status === 409 || status === 429 || status >= 500;

/**
 * The whole answer, once it is clear that Electric gave it and that all of it arrived. Electric's
 * client ends the stream for good over another 4xx, an answer without its headers or one cut off
 * halfway, and a proxy, a captive portal or a lost connection gives those. After an error the
 * stream tries again (`retryingShape`).
 */
async function shapeAnswer(response: Response) {
  if (!response.ok) {
    if (recoverable(response.status)) return response;
    // Left unread, it could keep one of the browser's few connections to the server busy.
    await response.body?.cancel();
    throw new ShapeRefusedError(response.status);
  }
  if (!response.headers.has('electric-handle')) {
    await response.body?.cancel();
    throw new Error('Not an answer from Electric');
  }
  return new Response((await response.text()) || null, response);
}

/** Keep Electric's stream alive but idle; its default handling terminates on a 426. */
export const compatibleShapeFetch: typeof fetch = async (input, init) => {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const table = new URL(input instanceof Request ? input.url : input, location.href).pathname;
  for (;;) {
    signal?.throwIfAborted();
    await waitForSync(() => !getSyncStatus().signedOut, signal);
    // The server holds a live request until there are rows, so ask what it answers at once. That
    // also tells the other streams that it is back.
    if (unreachable || (getSyncStatus().offline && !hasWriteToSend())) await reachServer(signal);
    try {
      // Never from the HTTP cache, whatever headers a server or proxy sent: a cached snapshot
      // counts as caught up and shows old rows as current (see `routes/shapes.ts`).
      const request = { ...withCurrentToken(input, init), cache: 'no-store' } as const;
      // The server holds a live request for some 20 seconds while nothing changes. After a refusal
      // it has to answer, or the app would not know that it is let through. After another failure
      // nothing would tell the outbox that the server is back.
      const response =
        refusedTables.has(table) || canTellOfReturn(table)
          ? await answeredAtOnce(compatibleFetch, input, request)
          : await compatibleFetch(input, request);
      // Electric makes a 401 terminal. Keep its local collection alive until reauthentication:
      // a refused current token waits for sign-in above, and a token replaced meanwhile is
      // retried with the new one after a breath.
      if (response.status === 401) {
        await pause(1000, signal);
        continue;
      }
      // Also an answer that says that the server's database or Electric is down.
      if (mayBeOwnAnswer(response)) noteLetThrough(table);
      if (response.ok) catchUp.downloading(input);
      const answer = await shapeAnswer(response);
      if (answer.status >= 500) {
        await reachServer(signal).catch(() => {});
        // After that check: the server can answer it before its database is back.
        noteAway(table);
      } else {
        noteReached();
        if (answer.ok) {
          tableIsBack(table);
          for (const listener of answerListeners) listener();
        }
      }
      return answer;
    } catch (error) {
      if (!(error instanceof CompatibilityError)) {
        if (signal?.aborted) throw error;
        // A check that was answered with an error need not be made again.
        if (error instanceof ProxySignInError) noteRefused(table);
        else if (error instanceof CheckError) updateSyncStatus({ offline: true });
        else await reachServer(signal).catch(() => {});
        noteAway(table);
        throw error;
      }
      await waitForSync(() => !getSyncStatus().incompatibility, signal);
    }
  }
};

/**
 * Whether the server would give this page the rows of a table now, for one whose own database is
 * silent. The check does not say so: a proxy can let it through and refuse the tables. Nor do the
 * streams, as a page that starts asks for no table before the device has said how far it has its rows.
 * So this asks for the table as a page without rows does, and leaves those unread.
 */
export async function serverGivesRows(shape: string) {
  const url = `${getServerUrl()}/api/shapes/${shape}?offset=-1`;
  const table = new URL(url, location.href).pathname;
  try {
    await checkCompatibility(true);
    const { incompatibility, signedOut } = getSyncStatus();
    if (incompatibility || signedOut) return false;
    const response = await compatibleFetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${getAuthToken() ?? ''}` },
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (!response.ok || !response.headers.has('electric-handle')) return false;
    noteLetThrough(table);
    noteReached();
    return true;
  } catch (error) {
    if (error instanceof ProxySignInError) noteRefused(table);
    return false;
  }
}
