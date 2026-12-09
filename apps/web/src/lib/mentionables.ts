import {
  type Mentionable,
  type MentionNames,
  mentionableSchema,
  mentionNames,
} from '@throw/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { api } from './api';
import { signedInUserId } from './collections';
import { useCommentRepliesSupport } from './compatibility';
import { getServerUrl } from './serverUrl';
import { readPreference, writePreference } from './storage';

/**
 * Who a comment can @mention in each workspace (docs/data-model.md, "Mentions"): its members
 * and agents, as the server last listed them. The list is kept on the device so `@` offers
 * them offline and mentions show their names now; until it arrives, a mention shows the name
 * it was written with.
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

/**
 * Asks the server for the workspace's participants, at most once a minute unless `force`d,
 * as Settings does after changing an agent.
 */
export function refreshMentionables(workspaceId: string, force = false) {
  if (!force && Date.now() - (fetchedAt.get(workspaceId) ?? 0) < FRESH_MS)
    return fetching.get(workspaceId);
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

/**
 * The workspace's participants as last listed, or an empty list without a workspace or before
 * the first answer. Refreshed from the server while it has mentions (`commentReplies`).
 */
export function useMentionables(workspaceId: string | null): readonly Mentionable[] {
  const supported = useCommentRepliesSupport();
  const list = useSyncExternalStore(subscribe, () => (workspaceId ? stored(workspaceId) : null));
  useEffect(() => {
    if (workspaceId && supported) void refreshMentionables(workspaceId);
  }, [workspaceId, supported]);
  return list ?? NONE;
}

const NONE: readonly Mentionable[] = [];

/**
 * An agent as this device last heard of it, from any workspace's list: its name, role line
 * and look, for drawing its mentions and the comments and changes it made (THR-201).
 */
export function agentLook(agentId: string | null | undefined): Mentionable | null {
  if (!agentId) return null;
  for (const list of lists.values())
    for (const mentionable of list ?? [])
      if (mentionable.kind === 'agent' && mentionable.id === agentId) return mentionable;
  return null;
}

/**
 * The agent a comment or change was made as, in its workspace, or null before the device has
 * heard of it (or for one made in the app). Refreshes the workspace's list like the editor.
 */
export function useAgent(workspaceId: string, agentId: string | null | undefined) {
  const list = useMentionables(agentId ? workspaceId : null);
  return useMemo(
    () => (agentId && list.find((item) => item.kind === 'agent' && item.id === agentId)) || null,
    [list, agentId],
  );
}

/**
 * The colors the workspace's agents wear now, as one string that changes with any of them. A
 * drawn mention reads its agent's color once (`mentionAttributes`), so a view keyed by this
 * redraws its mentions when the list arrives or a color changes.
 */
export function useAgentLooksKey(workspaceId: string | null) {
  const list = useMentionables(workspaceId);
  return useMemo(
    () =>
      list
        .filter((item) => item.kind === 'agent')
        .map((agent) => `${agent.id}:${agent.color ?? ''}`)
        .join(),
    [list],
  );
}

/** The names the workspace's participants have now, for showing mentions (`withMentionNames`). */
export function useMentionNames(workspaceId: string | null): MentionNames {
  const list = useMentionables(workspaceId);
  return useMemo(() => mentionNames(list), [list]);
}
