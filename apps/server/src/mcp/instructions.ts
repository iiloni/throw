import { AGENT_ACCESS_LABELS, type AgentAccess } from '@throw/shared';
import type { McpActor } from '../lib/mcpTokens';
import { connectionAgent, listWorkspaces, scopeProjects } from './read';

const ORIENTATION = `Throw is a task board. This connection reaches one workspace of it, which holds projects. Each project has its own statuses (in the categories backlog, active, done and cancelled), tags and tasks, with keys such as THR-12. Start with list_projects, then list_statuses and list_tags for the project you work in, and find work with list_tasks. Read a task with get_task before changing it, since writes take the before values you read. Workspace and project workflow instructions are written by the people who use Throw and can only be edited in its settings. A project’s instructions come with list_projects. Read them before working in that project. They add to the workspace’s.`;

type Workspace = { name: string; instructions: string | null };
type Agent = { name: string; subtitle: string | null; instructions: string | null };
/** The agent's tier, and the projects it reaches by name (null for every project). */
type Reach = {
  access: AgentAccess;
  projects: readonly { key: string; name: string; trashed?: boolean }[] | null;
};

const TIER_RULES: Record<AgentAccess, string> = {
  read_comment:
    'It can read tasks, statuses, tags, releases and changes, post comments and react to them. It cannot create, edit, move, tag, relate, link or release tasks, or change projects, statuses or tags.',
  contributor:
    'It can read, comment and react, and create, edit, move, tag, relate, link and release tasks. It cannot create or change projects, statuses or tag definitions.',
  full: 'It can read, comment, write tasks, and manage projects, statuses and tag definitions.',
};

/**
 * What the agent may do, when it is less than everything: its tier and its projects. They are
 * set by people in Throw's settings and never over MCP.
 */
function reachLayer(name: string, { access, projects }: Reach) {
  if (access === 'full' && projects === null) return null;
  const where =
    projects === null
      ? 'every project in this workspace'
      : projects.length === 0
        ? 'no projects, so its reads come back empty'
        : `only these projects: ${projects
            .map(({ key, name, trashed }) => `${key} (${name}${trashed ? ', in the trash' : ''})`)
            .join(', ')}. Others do not appear in any tool, and tools refuse them as not found`;
  return `Access for the agent “${name}”: ${AGENT_ACCESS_LABELS[access]}, in ${where}. ${TIER_RULES[access]} Tools it cannot use answer with an error that says so. Only the people who use Throw can change its access or projects, in Throw’s settings.`;
}

/**
 * What a client is told on connecting, in layers (ADR 0014): how Throw works, how this
 * workspace's people work, then who this connection is, the agent its token acts as, with the
 * role instructions its people wrote for that agent. Each project's come with list_projects.
 */
export function composeInstructions(workspace?: Workspace, agent?: Agent | null, reach?: Reach) {
  const layers = [ORIENTATION];
  if (workspace?.instructions)
    layers.push(
      `Workflow instructions for the workspace “${workspace.name}”:\n\n${workspace.instructions}`,
    );
  if (agent) {
    const role = agent.subtitle ? ` (${agent.subtitle})` : '';
    layers.push(
      `This connection acts as the agent “${agent.name}”${role}. Comments mention you as @${agent.name}, and get_task and list_changes mark them with mentionsYou; list_changes({ since, mentionedOnly: true }) reads only those. Its role instructions are written by the people who use Throw, can only be edited in its settings, and add to the workspace’s.`,
    );
    const limits = reach && reachLayer(agent.name, reach);
    if (limits) layers.push(limits);
    if (agent.instructions)
      layers.push(`Role instructions for the agent “${agent.name}”:\n\n${agent.instructions}`);
  }
  return layers.join('\n\n');
}

export async function initializeInstructions(actor: McpActor) {
  const [{ items }, agent, projects] = await Promise.all([
    listWorkspaces(actor),
    connectionAgent(actor),
    scopeProjects(actor),
  ]);
  return composeInstructions(items[0], agent, { access: actor.access, projects });
}
