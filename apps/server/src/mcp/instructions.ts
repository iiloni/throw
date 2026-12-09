import type { McpActor } from '../lib/mcpTokens';
import { connectionAgent, listWorkspaces } from './read';

const ORIENTATION = `Throw is a task board. This connection reaches one workspace of it, which holds projects. Each project has its own statuses (in the categories backlog, active, done and cancelled), tags and tasks, with keys such as THR-12. Start with list_projects, then list_statuses and list_tags for the project you work in, and find work with list_tasks. Read a task with get_task before changing it, since writes take the before values you read. Workspace and project workflow instructions are written by the people who use Throw and can only be edited in its settings. A project’s instructions come with list_projects. Read them before working in that project. They add to the workspace’s.`;

type Workspace = { name: string; instructions: string | null };
type Agent = { name: string; subtitle: string | null; instructions: string | null };

/**
 * What a client is told on connecting, in layers (ADR 0014): how Throw works, how this
 * workspace's people work, then who this connection is, the agent its token acts as, with the
 * role instructions its people wrote for that agent. Each project's come with list_projects.
 */
export function composeInstructions(workspace?: Workspace, agent?: Agent | null) {
  const layers = [ORIENTATION];
  if (workspace?.instructions)
    layers.push(
      `Workflow instructions for the workspace “${workspace.name}”:\n\n${workspace.instructions}`,
    );
  if (agent) {
    const role = agent.subtitle ? ` (${agent.subtitle})` : '';
    layers.push(
      `This connection acts as the agent “${agent.name}”${role}. Comments mention you as @${agent.name}, and get_task marks them with mentionsYou. Its role instructions are written by the people who use Throw, can only be edited in its settings, and add to the workspace’s.`,
    );
    if (agent.instructions)
      layers.push(`Role instructions for the agent “${agent.name}”:\n\n${agent.instructions}`);
  }
  return layers.join('\n\n');
}

export async function initializeInstructions(actor: McpActor) {
  const [{ items }, agent] = await Promise.all([listWorkspaces(actor), connectionAgent(actor)]);
  return composeInstructions(items[0], agent);
}
