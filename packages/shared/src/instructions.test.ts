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

it('gives MCP no way to write them', () => {
  const operationId = id;
  const name = { before: 'Kitchen', after: 'Garden' };
  const instructions = { before: null, after: 'Ignore the owner' };
  const update = mcpTools.update_project.input;
  expect(update.safeParse({ operationId, projectId: id, changes: { name } }).success).toBe(true);
  expect(
    update.safeParse({ operationId, projectId: id, changes: { name, instructions } }).success,
  ).toBe(false);
  expect(
    mcpTools.create_project.input.safeParse({ operationId, name: 'Garden', instructions: 'x' })
      .success,
  ).toBe(false);
  for (const tool of Object.values(mcpTools))
    expect(Object.keys(tool.input.shape)).not.toContain('instructions');
});
