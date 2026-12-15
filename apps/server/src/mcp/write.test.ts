import { mcpTools } from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createComment } from '../lib/commentWrites';
import { createTask, updateTask } from '../lib/taskWrites';
import { findFamily, findTask, isRecorded, requireTask } from './read';
import { addCommentTool, createTaskTool, moveTaskTool, updateTaskTool } from './write';

vi.mock('../lib/commentWrites', () => ({ createComment: vi.fn() }));
vi.mock('../lib/taskWrites', () => ({ createTask: vi.fn(), updateTask: vi.fn() }));
vi.mock('./read', () => ({
  findFamily: vi.fn(),
  findTask: vi.fn(),
  isRecorded: vi.fn(),
  requireProject: vi.fn(),
  requireTask: vi.fn(),
  exposeChanges: (changes: unknown[]) => changes,
  ToolError: class extends Error {},
}));

const actor = {
  tokenId: uuidv7(),
  userId: 'owner',
  workspaceId: uuidv7(),
  viaTokenName: 'Agent',
  viaAgentId: uuidv7(),
  agentName: 'Agent',
  access: 'full' as const,
  projectIds: null,
};
const task = { id: uuidv7(), key: 'THR-2' };
const projectId = uuidv7();
type Family = NonNullable<Awaited<ReturnType<typeof findFamily>>>;
const member = (fields: Partial<Family> & { id: string; key: string }): Family => ({
  projectId,
  parentId: null,
  statusName: 'In progress',
  category: 'active',
  effectivelyTrashed: false,
  hasSubtasks: false,
  ...fields,
});
/** Tasks `findFamily` finds by key or id. */
function family(...members: Family[]) {
  vi.mocked(findFamily).mockImplementation(async (_, reference) =>
    members.find((item) => item.id === reference || item.key === reference),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireTask).mockResolvedValue(task);
  family(member(task));
});

describe('MCP write tools', () => {
  test('uses the same create identity on retry, scoped to the calling token', async () => {
    vi.mocked(createTask).mockResolvedValue({ txid: null, changes: [] });
    vi.mocked(findFamily).mockImplementation(async (_, reference) =>
      member(reference === task.key ? task : { id: reference, key: 'THR-5' }),
    );
    const input = mcpTools.create_task.input.parse({
      projectId: uuidv7(),
      title: 'Stacked work',
      parent: 'THR-2',
      operationId: '019abcd0-abcd-7abc-8abc-abcdefabcdef',
    });
    await createTaskTool(actor, input);
    await createTaskTool(actor, { ...input, operationId: input.operationId!.toUpperCase() });
    await createTaskTool({ ...actor, tokenId: uuidv7() }, input);
    const [first, second, third] = vi.mocked(createTask).mock.calls.map(([, body]) => body);
    expect(first).toMatchObject({ parentId: task.id, title: 'Stacked work' });
    expect(first!.id).toBe(second!.id);
    expect(first!.id).not.toBe(third!.id);
  });

  test('passes the observed description version to the conflict rule and returns its outcome', async () => {
    vi.mocked(updateTask).mockResolvedValue({
      txid: null,
      refused: [{ field: 'description', reason: 'stale' }],
      changes: [
        {
          field: 'description',
          previous: uuidv7(),
          requested: uuidv7(),
          applied: false,
          reason: 'stale',
        },
      ],
    });
    const before = uuidv7();
    const input = mcpTools.update_task.input.parse({
      task: 'THR-2',
      changes: { description: { before, after: '**Draft**' } },
    });
    const result = await updateTaskTool(actor, input);
    expect(updateTask).toHaveBeenCalledWith(
      actor,
      task.id,
      expect.objectContaining({
        changes: {
          description: {
            before,
            after: {
              version: expect.any(String),
              document: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Draft', styles: { bold: true } }],
                },
              ],
            },
          },
        },
      }),
      undefined,
    );
    expect(result.changes).toEqual([expect.objectContaining({ applied: false, reason: 'stale' })]);
  });

  test('passes an unreachable neighbor as an invalid placement without losing the status edit', async () => {
    vi.mocked(findTask).mockResolvedValue(undefined);
    vi.mocked(updateTask).mockResolvedValue({ txid: 2, refused: [], changes: [] });
    const before = { statusId: uuidv7(), priority: 3, parentId: null };
    const statusId = uuidv7();
    await moveTaskTool(
      actor,
      mcpTools.move_task.input.parse({
        task: task.id,
        before,
        statusId,
        placement: { side: 'before', neighbor: 'THR-9' },
      }),
    );
    expect(updateTask).toHaveBeenCalledWith(
      actor,
      task.id,
      expect.objectContaining({
        changes: { statusId: { before: before.statusId, after: statusId } },
      }),
      { before, relative: null },
    );
  });

  test('sends a parent change by key as ids, in the one update the app sends', async () => {
    const before = member({ id: uuidv7(), key: 'THR-3' });
    const after = member({ id: uuidv7(), key: 'THR-4' });
    family(member({ ...task, parentId: before.id }), before, after);
    vi.mocked(updateTask).mockResolvedValue({
      txid: 3,
      refused: [],
      changes: [{ field: 'parentId', previous: before.id, requested: after.id, applied: true }],
    });
    const result = await updateTaskTool(
      actor,
      mcpTools.update_task.input.parse({
        task: 'THR-2',
        changes: { parentId: { before: 'THR-3', after: 'THR-4' } },
      }),
    );
    expect(updateTask).toHaveBeenCalledWith(
      actor,
      task.id,
      expect.objectContaining({ changes: { parentId: { before: before.id, after: after.id } } }),
      undefined,
    );
    expect(result.notice).toBeUndefined();
  });

  test('makes a subtask top-level with null', async () => {
    const parent = member({ id: uuidv7(), key: 'THR-3' });
    family(member({ ...task, parentId: parent.id }), parent);
    vi.mocked(updateTask).mockResolvedValue({ txid: 3, refused: [], changes: [] });
    await updateTaskTool(
      actor,
      mcpTools.update_task.input.parse({
        task: task.id,
        changes: { parentId: { before: parent.id, after: null } },
      }),
    );
    expect(updateTask).toHaveBeenCalledWith(
      actor,
      task.id,
      expect.objectContaining({ changes: { parentId: { before: parent.id, after: null } } }),
      undefined,
    );
  });

  test.each([
    ['a subtask', { parentId: uuidv7() }, {}, 'THR-3 is a subtask'],
    ['another project', { projectId: uuidv7() }, {}, 'THR-3 is in another project'],
    ['a trashed task', { effectivelyTrashed: true }, {}, 'THR-3 is in the trash'],
    ['any task while it has subtasks', {}, { hasSubtasks: true }, 'THR-2 has subtasks'],
  ])('refuses %s as the new parent before writing', async (_, parent, own, message) => {
    family(member({ ...task, ...own }), member({ id: uuidv7(), key: 'THR-3', ...parent }));
    await expect(
      updateTaskTool(
        actor,
        mcpTools.update_task.input.parse({
          task: 'THR-2',
          changes: { parentId: { before: null, after: 'THR-3' } },
        }),
      ),
    ).rejects.toThrow(message);
    expect(updateTask).not.toHaveBeenCalled();
  });

  test('refuses a parent it cannot find, and the task itself', async () => {
    const change = (after: string) =>
      updateTaskTool(
        actor,
        mcpTools.update_task.input.parse({
          task: 'THR-2',
          changes: { parentId: { before: null, after } },
        }),
      );
    await expect(change('THR-9')).rejects.toThrow('Parent task THR-9 not found');
    await expect(change('THR-2')).rejects.toThrow('its own parent');
    expect(updateTask).not.toHaveBeenCalled();
  });

  test('passes a retried parent change to the recorded answer without weighing it again', async () => {
    vi.mocked(isRecorded).mockResolvedValue(true);
    const gone = uuidv7();
    vi.mocked(updateTask).mockResolvedValue({ txid: null, refused: [], changes: [] });
    await updateTaskTool(
      actor,
      mcpTools.update_task.input.parse({
        task: 'THR-2',
        operationId: uuidv7(),
        changes: { parentId: { before: null, after: gone } },
      }),
    );
    expect(updateTask).toHaveBeenCalledWith(
      actor,
      task.id,
      expect.objectContaining({ changes: { parentId: { before: null, after: gone } } }),
      undefined,
    );
  });

  test('says when the new parent is closed and the task open', async () => {
    const parent = member({ id: uuidv7(), key: 'THR-3', category: 'done', statusName: 'Done' });
    family(member(task), parent);
    vi.mocked(updateTask).mockResolvedValue({
      txid: 3,
      refused: [],
      changes: [{ field: 'parentId', previous: null, requested: parent.id, applied: true }],
    });
    const input = mcpTools.update_task.input.parse({
      task: 'THR-2',
      changes: { parentId: { before: null, after: 'THR-3' } },
    });
    expect((await updateTaskTool(actor, input)).notice).toBe(
      'The parent THR-3 is already closed (Done). THR-2 is open, so the board shows it as a card of its own in its status. Reopen THR-3, or choose another parent, if its work is not finished.',
    );
    // Refused, the task did not move under it.
    vi.mocked(updateTask).mockResolvedValue({
      txid: null,
      refused: [{ field: 'parentId', reason: 'stale' }],
      changes: [
        {
          field: 'parentId',
          previous: uuidv7(),
          requested: parent.id,
          applied: false,
          reason: 'stale',
        },
      ],
    });
    expect((await updateTaskTool(actor, input)).notice).toBeUndefined();
  });

  test('a blank comment cannot reach the shared write function', async () => {
    await expect(addCommentTool(actor, { task: task.id, body: '\n ' })).rejects.toThrow(
      'Write some text',
    );
    expect(createComment).not.toHaveBeenCalled();
  });
});
