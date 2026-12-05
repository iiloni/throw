import {
  comparePositions,
  positionBetween,
  updateWorkspaceSchema,
  type Workspace,
} from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import { workspacesCollection, write } from './collections';

/** Workspaces in their arranged order. Two devices can hand out one position; ids settle it. */
export function workspacesInOrder(workspaces: Iterable<Workspace>) {
  return [...workspaces].sort(
    (a, b) => comparePositions(a.position, b.position) || comparePositions(a.id, b.id),
  );
}

export function createWorkspace(name: string) {
  const ordered = workspacesInOrder(workspacesCollection.values());
  const id = uuidv7();
  write(() =>
    workspacesCollection.insert({
      id,
      name: name.trim(),
      position: positionBetween(ordered.at(-1)?.position ?? null, null),
    }),
  );
  return id;
}

export function renameWorkspace(id: string, name: string) {
  if (!workspacesCollection.has(id)) return;
  const changes = updateWorkspaceSchema.parse({ name });
  write(() => workspacesCollection.update(id, (workspace) => Object.assign(workspace, changes)));
}

/** Sets what connected agents read about working here. Empty text clears it. */
export function setWorkspaceInstructions(id: string, text: string) {
  if (!workspacesCollection.has(id)) return;
  const changes = updateWorkspaceSchema.parse({ instructions: text });
  write(() => workspacesCollection.update(id, (workspace) => Object.assign(workspace, changes)));
}

/** Puts a workspace between two others in the user's list; null is either end. */
export function moveWorkspace(id: string, before: Workspace | null, after: Workspace | null) {
  if (!workspacesCollection.has(id)) return;
  const position = positionBetween(before?.position ?? null, after?.position ?? null);
  write(() =>
    workspacesCollection.update(id, (workspace) => {
      workspace.position = position;
    }),
  );
}

/**
 * Deletes a workspace for good. The server removes everything in it with the workspace, and
 * the device's copies of those rows leave as the deletes sync back. It skips the trash.
 */
export function deleteWorkspace(id: string) {
  if (!workspacesCollection.has(id)) return;
  write(() => workspacesCollection.delete(id));
}
