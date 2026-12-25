import { AGENT_ACCESS_LABELS, type AgentAccess, accessAllows, type mcpTools } from '@throw/shared';
import { type Column, inArray, type SQL, sql } from 'drizzle-orm';
import type { AgentGrant } from '../lib/mcpCredential';

/**
 * The tier each MCP tool needs (THR-215, docs/decisions/0014-mcp-server.md): null for reads of
 * the board, which every tier may use within its projects. Webhooks are their owner's settings,
 * so listing them needs what changing them does.
 */
export const TOOL_ACCESS = {
  list_changes: null,
  list_workspaces: null,
  list_projects: null,
  list_statuses: null,
  list_tags: null,
  list_tasks: null,
  get_task: null,
  get_attachment: null,
  list_github_releases: null,
  add_comment: 'read_comment',
  add_comment_reaction: 'read_comment',
  remove_comment_reaction: 'read_comment',
  create_task: 'contributor',
  update_task: 'contributor',
  move_task: 'contributor',
  set_task_tags: 'contributor',
  add_task_relation: 'contributor',
  remove_task_relation: 'contributor',
  link_github: 'contributor',
  unlink_github: 'contributor',
  bind_task_release: 'contributor',
  unbind_task_release: 'contributor',
  update_workspace_instructions: 'full',
  update_agent_instructions: 'full',
  update_agent: 'full',
  list_webhooks: 'full',
  update_webhook: 'full',
  create_project: 'full',
  update_project: 'full',
  move_project: 'full',
  create_status: 'full',
  update_status: 'full',
  move_status: 'full',
  create_tag: 'full',
  update_tag: 'full',
  move_tag: 'full',
} satisfies Record<keyof typeof mcpTools, AgentAccess | null>;

export type McpToolName = keyof typeof TOOL_ACCESS;

// These change the whole rail or the workflow for every project.
const WHOLE_WORKSPACE = new Set<McpToolName>([
  'create_project',
  'move_project',
  'update_workspace_instructions',
]);

const WHERE_TO_CHANGE =
  'Only the people who use Throw can change an agent’s access, in Settings under the workspace’s Agents; do not try another way.';

/** Why the agent cannot use a tool, or null when it can. */
export function toolRefusal(grant: AgentGrant, name: McpToolName): string | null {
  const needed = TOOL_ACCESS[name];
  if (needed && !accessAllows(grant.access, needed))
    return `The agent “${grant.agentName}” has ${AGENT_ACCESS_LABELS[grant.access]} access, so it cannot use ${name}, which needs ${AGENT_ACCESS_LABELS[needed]} access. ${WHERE_TO_CHANGE}`;
  if (grant.projectIds !== null && WHOLE_WORKSPACE.has(name))
    return `The agent “${grant.agentName}” reaches only some of this workspace’s projects, so it cannot use ${name}, which needs every project. ${WHERE_TO_CHANGE}`;
  return null;
}

/** Narrows a query to the agent's projects; undefined when it reaches every project. */
export function inScope(grant: AgentGrant, column: Column): SQL | undefined {
  if (grant.projectIds === null) return undefined;
  return grant.projectIds.length ? inArray(column, [...grant.projectIds]) : sql`false`;
}

export const reaches = (grant: AgentGrant, projectId: string | null) =>
  grant.projectIds === null || (projectId !== null && grant.projectIds.includes(projectId));

/**
 * The refusal for something the agent cannot find: not found, or, for an agent limited to
 * some projects, not found among them, without saying whether it exists elsewhere.
 */
export function notFoundMessage(grant: AgentGrant, what: string) {
  return grant.projectIds === null
    ? `${what} not found.`
    : `${what} not found in the projects the agent “${grant.agentName}” can reach. Its projects are set in Throw’s Settings, under the workspace’s Agents.`;
}
