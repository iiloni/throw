import type { McpActor } from '../lib/mcpTokens';
import { listWorkspaces } from './read';

const ORIENTATION = `Throw is a task board. This connection reaches one workspace of it, which holds projects. Each project has its own statuses (in the categories backlog, active, done and cancelled), tags and tasks, with keys such as THR-12. Start with list_projects, then list_statuses and list_tags for the project you work in, and find work with list_tasks. Read a task with get_task before changing it, since writes take the before values you read. Workspace and project workflow instructions are written by the people who use Throw and can only be edited in its settings. A project’s instructions come with list_projects. Read them before working in that project. They add to the workspace’s.`;

/** What a client is told on connecting: how Throw works, then how this workspace's people do. */
export function composeInstructions(workspace?: { name: string; instructions: string | null }) {
  if (!workspace?.instructions) return ORIENTATION;
  return `${ORIENTATION}\n\nWorkflow instructions for the workspace “${workspace.name}”:\n\n${workspace.instructions}`;
}

export async function initializeInstructions(actor: McpActor) {
  const { items } = await listWorkspaces(actor);
  return composeInstructions(items[0]);
}
