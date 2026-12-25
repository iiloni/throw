import { AGENT_ACCESS_TIERS, type AgentAccess, mcpTools } from '@throw/shared';
import { describe, expect, test } from 'vitest';
import type { AgentGrant } from '../lib/mcpCredential';
import { inScope, notFoundMessage, reaches, TOOL_ACCESS, toolRefusal } from './grant';

const grant = (access: AgentAccess, projectIds: string[] | null = null): AgentGrant => ({
  agentName: 'Reviewer',
  access,
  projectIds,
});
const names = Object.keys(mcpTools) as (keyof typeof mcpTools)[];
const allowed = (access: AgentAccess, projectIds: string[] | null = null) =>
  names.filter((name) => toolRefusal(grant(access, projectIds), name) === null).sort();

describe('agent access tiers (THR-215)', () => {
  test('every tool names the tier it needs', () => {
    expect(Object.keys(TOOL_ACCESS).sort()).toEqual([...names].sort());
  });

  test('read & comment reads, comments and reacts, and nothing else', () => {
    expect(allowed('read_comment')).toEqual(
      [
        'add_comment',
        'add_comment_reaction',
        'get_attachment',
        'get_task',
        'list_changes',
        'list_github_releases',
        'list_projects',
        'list_statuses',
        'list_tags',
        'list_tasks',
        'list_workspaces',
        'remove_comment_reaction',
      ].sort(),
    );
  });

  test('a contributor also writes tasks, but not projects, statuses or tags', () => {
    const contributor = allowed('contributor');
    for (const name of [
      'create_task',
      'update_task',
      'move_task',
      'set_task_tags',
      'add_task_relation',
      'remove_task_relation',
      'link_github',
      'unlink_github',
      'bind_task_release',
      'unbind_task_release',
    ] as const)
      expect(contributor).toContain(name);
    for (const name of names.filter((name) =>
      /_(project|status|tag|instructions|agent|webhooks?)$/.test(name),
    ))
      expect(contributor).not.toContain(name);
  });

  test('full access uses every tool, and tiers only widen', () => {
    expect(allowed('full')).toEqual([...names].sort());
    for (const [narrow, wide] of [
      [AGENT_ACCESS_TIERS[0], AGENT_ACCESS_TIERS[1]],
      [AGENT_ACCESS_TIERS[1], AGENT_ACCESS_TIERS[2]],
    ] as const)
      for (const name of allowed(narrow)) expect(allowed(wide)).toContain(name);
  });

  test('a refusal says which tier is needed and where people change it', () => {
    const refusal = toolRefusal(grant('read_comment'), 'create_task');
    expect(refusal).toContain('“Reviewer” has Read & comment access');
    expect(refusal).toContain('needs Contributor access');
    expect(refusal).toContain('Settings');
  });

  test('an agent limited to some projects cannot make or reorder projects', () => {
    const scoped = allowed('full', ['p1']);
    expect(scoped).not.toContain('create_project');
    expect(scoped).not.toContain('move_project');
    expect(scoped).toContain('update_project');
    expect(scoped).toContain('update_agent_instructions');
    expect(scoped).toContain('update_agent');
    expect(scoped).toContain('update_webhook');
    expect(scoped).not.toContain('update_workspace_instructions');
    expect(toolRefusal(grant('full', ['p1']), 'create_project')).toContain('needs every project');
  });
});

describe('agent project scopes (THR-215)', () => {
  test('reaches every project, an allowlist, or none', () => {
    expect(reaches(grant('full'), 'p1')).toBe(true);
    expect(reaches(grant('full', ['p1']), 'p1')).toBe(true);
    expect(reaches(grant('full', ['p1']), 'p2')).toBe(false);
    expect(reaches(grant('full', ['p1']), null)).toBe(false);
    expect(reaches(grant('full', []), 'p1')).toBe(false);
  });

  test('narrows queries only when limited', async () => {
    const { projects } = await import('../db/schema');
    expect(inScope(grant('full'), projects.id)).toBeUndefined();
    expect(inScope(grant('full', ['p1']), projects.id)).toBeDefined();
    expect(inScope(grant('full', []), projects.id)).toBeDefined();
  });

  test('says not found without saying where something else is', () => {
    expect(notFoundMessage(grant('full'), 'Task')).toBe('Task not found.');
    const scoped = notFoundMessage(grant('full', ['p1']), 'Task');
    expect(scoped).toContain('Task not found in the projects the agent “Reviewer” can reach');
  });
});
