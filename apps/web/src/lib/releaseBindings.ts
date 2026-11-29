import type { TaskGithubRelease } from '@throw/shared';
import { useMemo } from 'react';
import { ApiError, api } from './api';
import { awaitReleaseBindingsTxid } from './collections';
import { CompatibilityError } from './compatibility';
import { createStore } from './store';

/**
 * Binding tasks to the releases that shipped them (ADR 0017), online only. The server makes the
 * row, so the change shows at once from here and gives way to the stream, or is taken back if
 * the server refuses it.
 */

type Binding = Pick<TaskGithubRelease, 'taskId' | 'releaseId'>;
type Change = Binding & { bound: boolean };

const keyOf = ({ taskId, releaseId }: Binding) => `${taskId}:${releaseId}`;
const changes = createStore<ReadonlyMap<string, Change>>(new Map());
/** Changes outlast their write a while, since a list emptied by sync holds its last rows. */
const HELD_AFTER_MS = 10_000;
/** The last write of each binding, so quick changes of mind reach the server in order. */
const writes = new Map<string, Promise<unknown>>();

function forget(change: Change) {
  const key = keyOf(change);
  // A later change of the same binding has its own write to wait for.
  if (changes.get().get(key) !== change) return;
  const next = new Map(changes.get());
  next.delete(key);
  changes.set(next);
}

/** The task's bindings as they will be once the changes on their way are made. */
export function shownReleaseBindings(
  taskId: string,
  bindings: readonly Binding[],
  pending: ReadonlyMap<string, Change>,
): readonly Binding[] {
  const own = [...pending.values()].filter((change) => change.taskId === taskId);
  if (own.length === 0) return bindings;
  return [
    ...bindings.filter((binding) => !pending.has(keyOf(binding))),
    ...own.filter((change) => change.bound),
  ];
}

export function useShownReleaseBindings(taskId: string, bindings: readonly Binding[]) {
  const pending = changes.use();
  return useMemo(
    () => shownReleaseBindings(taskId, bindings, pending),
    [taskId, bindings, pending],
  );
}

export class ReleaseBindingError extends Error {}

function bindingErrorMessage(error: unknown, bound: boolean) {
  if (error instanceof CompatibilityError)
    return error.issue === 'server-too-old'
      ? 'This server has no GitHub releases.'
      : 'Update Throw to change releases.';
  if (error instanceof ApiError) {
    if (error.status === 404) return 'This task or release can no longer be changed.';
    return bound
      ? 'The release could not be added. Try again.'
      : 'The release could not be removed. Try again.';
  }
  return 'Could not reach the server. Try again once you are connected.';
}

/** Binds the task to a release of its project, or unbinds it. Works while disconnected too. */
export async function setReleaseBinding(
  projectId: string,
  releaseId: string,
  taskId: string,
  bound: boolean,
) {
  const change: Change = { taskId, releaseId, bound };
  const key = keyOf(change);
  changes.set(new Map(changes.get()).set(key, change));
  const write = (writes.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => api.setGithubReleaseBinding(projectId, releaseId, taskId, bound));
  writes.set(key, write);
  try {
    const { txid } = await write;
    if (txid !== null) await awaitReleaseBindingsTxid(txid);
    setTimeout(() => forget(change), HELD_AFTER_MS);
  } catch (error) {
    forget(change);
    throw new ReleaseBindingError(bindingErrorMessage(error, bound));
  } finally {
    if (writes.get(key) === write) writes.delete(key);
  }
}
