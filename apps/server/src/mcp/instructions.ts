import { AGENT_ACCESS_LABELS, type AgentAccess } from '@throw/shared';
import {
  isShared,
  type McpActor,
  type SharedCredential,
  type TokenAgent,
  tokenAgents,
} from '../lib/mcpCredential';
import { connectionAgent, listWorkspaces, scopeProjects, workspaceProjects } from './read';

const ORIENTATION = `Throw is a task board. This connection reaches one workspace of it, which holds projects. Each project has its own statuses (in the categories backlog, active, done and cancelled), tags and tasks, with keys such as THR-12. Start with list_projects, then list_statuses and list_tags for the project you work in, and find work with list_tasks. Read a task with get_task before changing it, since writes take the before values you read. Its attachments come with get_attachment, as a link to the original file and pictures to look at. If you have a shell, download a recording and pull frames yourself (with ffmpeg) as densely as the bug needs, or give it to a model that watches video. Full access lets an agent edit its own role instructions and the instructions of projects it reaches. Editing workspace instructions requires Full access to every project. Full access also lets an agent tune the webhooks that wake it (list_webhooks, update_webhook) and edit its own name and look (update_agent). A project’s instructions come with list_projects. Read them before working in that project. They add to the workspace’s.`;

type Workspace = { name: string; instructions: string | null };
type Agent = { name: string; subtitle: string | null; instructions: string | null };
/** The agent's tier, and the projects it reaches by name (null for every project). */
type Reach = {
  access: AgentAccess;
  projects: readonly { key: string; name: string; trashed?: boolean }[] | null;
};

const TIER_RULES: Record<AgentAccess, string> = {
  read_comment:
    'It can read tasks, their attachments, statuses, tags, releases and changes, post comments and react to them. It cannot create, edit, move, tag, relate, link or release tasks, or change projects, statuses or tags.',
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
 * role instructions for that agent. Each project's come with list_projects.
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
      `This connection acts as the agent “${agent.name}”${role}. Comments mention you as @${agent.name}, and get_task and list_changes mark them with mentionsYou, and replies others write to your comments with repliesToYou; list_changes({ since, mentionedOnly: true }) reads only those. Its role instructions add to the workspace’s.`,
    );
    const limits = reach && reachLayer(agent.name, reach);
    if (limits) layers.push(limits);
    if (agent.instructions)
      layers.push(`Role instructions for the agent “${agent.name}”:\n\n${agent.instructions}`);
  }
  return layers.join('\n\n');
}

type Project = { id: string; key: string; name: string; trashed?: boolean };
type RosterAgent = Pick<
  TokenAgent,
  'id' | 'name' | 'subtitle' | 'paused' | 'access' | 'projectIds'
>;

/** One line of a shared token's roster: who, what it may do, and where. */
function rosterLine(agent: RosterAgent, isDefault: boolean, projects: readonly Project[]) {
  const role = agent.subtitle ? ` (${agent.subtitle})` : '';
  const named =
    agent.projectIds === null ? null : projects.filter(({ id }) => agent.projectIds!.includes(id));
  const where =
    named === null
      ? 'every project'
      : named.length === 0
        ? 'no projects'
        : `only ${named
            .map(({ key, name, trashed }) => `${key} (${name}${trashed ? ', in the trash' : ''})`)
            .join(', ')}`;
  const marks = [
    isDefault ? ' The default.' : '',
    agent.paused ? ' Paused, so calls as it are refused until it is resumed.' : '',
  ].join('');
  return `- “${agent.name}”${role}: ${AGENT_ACCESS_LABELS[agent.access]} access, in ${where}.${marks}`;
}

/**
 * What a shared token's client is told on connecting (THR-237): how Throw works and how this
 * workspace's people work, as for any token, then that each call acts as one of its agents,
 * with a short roster. Each agent's role instructions come with list_agents.
 */
export function composeSharedInstructions(
  workspace: Workspace | undefined,
  roster: readonly RosterAgent[],
  defaultAgentId: string | null,
  projects: readonly Project[],
) {
  const base = composeInstructions(workspace);
  const fallback = roster.find(({ id }) => id === defaultAgentId);
  const how = `This connection is shared by several agents, and each tool call acts as one of them: pass asAgent with the agent’s name or id on every call${
    fallback ? `, or leave it out to act as “${fallback.name}”, the default` : ''
  }. Comments, history and @mentions follow the agent a call acts as: get_task and list_changes mark comments that mention it with mentionsYou and replies others write to its comments with repliesToYou, list_changes({ since, mentionedOnly: true }) reads only those, and list_changes leaves out its own writes unless includeOwn is true. Each agent’s access and projects apply to the calls that act as it. Call list_agents to read each agent’s role instructions and follow them alongside the workspace’s. An agent with Full access to every project can also edit the role instructions, name and look of other agents on this connection. Only the people who use Throw can change which agents this connection acts as, in Throw’s settings.`;
  const list = roster.length
    ? `Agents this connection can act as:\n${roster
        .map((agent) => rosterLine(agent, agent.id === fallback?.id, projects))
        .join('\n')}`
    : 'This connection cannot act as any agent now, so its tools are refused until its people give it one in Throw’s settings.';
  return [base, how, list].join('\n\n');
}

export async function initializeInstructions(connection: McpActor | SharedCredential) {
  if (isShared(connection)) {
    const [{ items }, roster, projects] = await Promise.all([
      listWorkspaces(connection),
      tokenAgents(connection),
      workspaceProjects(connection),
    ]);
    return composeSharedInstructions(items[0], roster, connection.defaultAgentId, projects);
  }
  const [{ items }, agent, projects] = await Promise.all([
    listWorkspaces(connection),
    connectionAgent(connection),
    scopeProjects(connection),
  ]);
  return composeInstructions(items[0], agent, { access: connection.access, projects });
}
