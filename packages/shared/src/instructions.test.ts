import { describe, expect, it } from 'vitest';
import { MAX_INSTRUCTIONS_LENGTH } from './instructions';
import { mcpTools } from './mcp';
import { projectSchema, updateProjectSchema } from './projects';
import { createWorkspaceSchema, updateWorkspaceSchema, workspaceSchema } from './workspaces';

const id = '0199a0a0-0000-7000-8000-000000000001';

describe.each([
  ['workspace', updateWorkspaceSchema],
  ['project', updateProjectSchema],
])('%s instructions', (_name, schema) => {
  it('are trimmed, and null when nothing is left', () => {
    expect(schema.parse({ instructions: '  # Flow\n\nShip it.\n' })).toEqual({
      instructions: '# Flow\n\nShip it.',
    });
    for (const instructions of ['', ' \n\t', null])
      expect(schema.parse({ instructions })).toEqual({ instructions: null });
  });

  it('are limited once trimmed', () => {
    const longest = 'a'.repeat(MAX_INSTRUCTIONS_LENGTH);
    expect(schema.parse({ instructions: ` ${longest}\n` })).toEqual({ instructions: longest });
    expect(schema.safeParse({ instructions: `${longest}a` }).success).toBe(false);
  });

  it('are left alone by an update that omits them', () => {
    expect(schema.parse({ name: 'Renamed' })).toEqual({ name: 'Renamed' });
  });
});

it('accepts rows from a server without instructions', () => {
  const workspace = { id, name: 'Personal', position: 'a0' };
  expect(workspaceSchema.parse(workspace)).toEqual(workspace);
  expect(createWorkspaceSchema.parse({ ...workspace, instructions: 'Later' })).toEqual(workspace);
  const project = {
    id,
    workspaceId: id,
    name: 'Kitchen',
    color: 'teal',
    icon: null,
    position: 'a0',
    key: 'KIT',
    priorityNames: ['', '', '', '', ''],
    deletedAt: null,
  };
  expect(projectSchema.parse(project)).toEqual(project);
});

describe('MCP instructions', () => {
  const operationId = id;
  const longest = 'a'.repeat(MAX_INSTRUCTIONS_LENGTH);
  const tooLong = `${longest}a`;

  it('normalizes project instructions on creation and on both sides of an edit', () => {
    const create = mcpTools.create_project.input;
    const project = { operationId, name: 'Garden' };
    expect(create.parse({ ...project, instructions: ` ${longest} ` }).instructions).toBe(longest);
    expect(create.safeParse({ ...project, instructions: tooLong }).success).toBe(false);
    const update = mcpTools.update_project.input;
    const edit = (instructions: object) => ({
      operationId,
      projectId: id,
      changes: { instructions },
    });
    expect(update.parse(edit({ before: '  Read  ', after: '' })).changes.instructions).toEqual({
      before: 'Read',
      after: null,
    });
    expect(update.safeParse(edit({ after: 'Write' })).success).toBe(false);
    expect(update.safeParse(edit({ before: null, after: tooLong })).success).toBe(false);
  });

  it('replays project snapshots saved before the server included instructions', () => {
    const current = {
      id,
      name: 'Garden',
      key: 'GDN',
      color: 'teal',
      icon: null,
      position: 'a0',
      priorityNames: ['', '', '', '', ''],
      trashed: false,
    };
    const saved = { operationId, outcome: 'applied', conflicts: [], current };
    expect(mcpTools.update_project.output.parse(saved)).toEqual(saved);
  });

  for (const tool of ['update_workspace_instructions', 'update_agent_instructions'] as const) {
    it(`validates ${tool} and returns the current instructions for either outcome`, () => {
      const { input, output } = mcpTools[tool];
      const edit = { operationId, before: '  Read  ', after: '  ' };
      expect(input.parse(edit)).toEqual({ operationId, before: 'Read', after: null });
      expect(input.parse({ operationId, before: null, after: ` ${longest} ` }).after).toBe(longest);
      for (const invalid of [
        { operationId, after: null },
        { operationId, before: null },
        { before: null, after: null },
        { ...edit, before: tooLong },
        { ...edit, after: tooLong },
        { ...edit, access: 'full' },
        { ...edit, projectIds: null },
        { ...edit, name: 'Other' },
        { ...edit, paused: false },
        { ...edit, userId: id },
      ])
        expect(input.safeParse(invalid).success).toBe(false);
      for (const outcome of ['applied', 'conflict']) {
        const conflicts = outcome === 'applied' ? [] : ['instructions'];
        const current = {
          id,
          name: 'Studio',
          instructions: outcome === 'applied' ? null : 'Changed',
        };
        const result = { operationId, outcome, current, conflicts };
        expect(output.parse(result)).toEqual(result);
      }
    });
  }
});
