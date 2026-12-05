import { type Mentionable, mentionableSchema, mentionIndex } from '@throw/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { api } from './api';
import { getSignedInUser } from './auth';
import { commentsCollection, signedInUserId } from './collections';
import { useCommentRepliesSupport } from './compatibility';
import { getServerUrl } from './serverUrl';
import { readPreference, writePreference } from './storage';

/**
 * Who a comment can @mention in each workspace (docs/data-model.md, "Mentions"): its members
 * and agents, as the server last listed them. The list is kept on the device so comments draw
 * their mentions offline; before the first answer, the signed-in person and the agents that
 * have commented stand in.
 */

const listSchema = z.array(mentionableSchema);
const key = (workspaceId: string) =>
  `throw-mentionables:${getServerUrl()}:${signedInUserId}:${workspaceId}`;

/** How long a fetched list is trusted before a newly mounted editor asks again. */
const FRESH_MS = 60_000;

const listeners = new Set<() => void>();
const lists = new Map<string, Mentionable[] | null>();
const fetchedAt = new Map<string, number>();
const fetching = new Map<string, Promise<void>>();

function stored(workspaceId: string): Mentionable[] | null {
  if (!lists.has(workspaceId))
    lists.set(workspaceId, readPreference(key(workspaceId), listSchema.nullable(), null));
  return lists.get(workspaceId) ?? null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Asks the server for the workspace's participants, at most once a minute. */
export function refreshMentionables(workspaceId: string) {
  if (Date.now() - (fetchedAt.get(workspaceId) ?? 0) < FRESH_MS) return fetching.get(workspaceId);
  const running = fetching.get(workspaceId);
  if (running) return running;
  const request = api
    .mentionables(workspaceId)
    .then(({ mentionables }) => {
      fetchedAt.set(workspaceId, Date.now());
      lists.set(workspaceId, mentionables);
      try {
        writePreference(key(workspaceId), mentionables);
      } catch {
        // The live list still applies when the offline copy cannot be written.
      }
      for (const listener of listeners) listener();
    })
    // Offline, or the server is out of reach: the stored list stands.
    .catch(() => undefined)
    .finally(() => fetching.delete(workspaceId));
  fetching.set(workspaceId, request);
  return request;
}

/** Before the server has answered: the person signed in, and agents that have commented. */
function standIns(workspaceId: string): Mentionable[] {
  const user = getSignedInUser();
  const agents = new Set<string>();
  for (const comment of commentsCollection.values())
    if (comment.workspaceId === workspaceId && comment.viaTokenName)
      agents.add(comment.viaTokenName);
  return [
    ...(user ? [{ kind: 'person' as const, name: user.name, userId: user.id }] : []),
    ...[...agents].map((name) => ({ kind: 'agent' as const, name, userId: null })),
  ];
}

/**
 * The workspace's participants, longest name first (`mentionIndex`), or an empty list without
 * a workspace. Refreshed from the server while it has mentions (`commentReplies`).
 */
export function useMentionables(workspaceId: string | null): Mentionable[] {
  const supported = useCommentRepliesSupport();
  const list = useSyncExternalStore(subscribe, () => (workspaceId ? stored(workspaceId) : null));
  useEffect(() => {
    if (workspaceId && supported) void refreshMentionables(workspaceId);
  }, [workspaceId, supported]);
  return useMemo(
    () => (workspaceId ? mentionIndex(list ?? standIns(workspaceId)) : []),
    [workspaceId, list],
  );
}
