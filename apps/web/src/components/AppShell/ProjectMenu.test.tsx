import type { Project } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ShellState } from '@/components/AppShell/shell';

const actions = vi.hoisted(() => ({ moveProject: vi.fn() }));
vi.mock('@/lib/projects', () => actions);
vi.mock('@/lib/auth', () => ({ pagePath: (path: string) => path }));

import { projectActions } from './ProjectMenu';

const project = (id: string, position: string): Project => ({
  id,
  workspaceId: 'w1',
  name: id,
  color: 'teal',
  icon: null,
  position,
  key: null,
  priorityNames: ['', '', '', '', ''],
  deletedAt: null,
});
const projects = [project('p1', 'a0'), project('p2', 'a1'), project('p3', 'a2')];
const shell = { projects } as unknown as ShellState;
const labels = (target: Project) =>
  projectActions(shell, target).map((group) => group.map((action) => action.label));
const run = (target: Project, label: string) =>
  projectActions(shell, target)
    .flat()
    .find((action) => action.label === label)
    ?.onSelect();

beforeEach(() => actions.moveProject.mockReset());

it('offers moves in the rail only where a project can go', () => {
  expect(labels(projects[0]!).at(-1)).toEqual(['Move down']);
  expect(labels(projects[1]!).at(-1)).toEqual(['Move up', 'Move down']);
  expect(labels(projects[2]!).at(-1)).toEqual(['Move up']);
  const alone = { projects: [projects[0]] } as unknown as ShellState;
  expect(projectActions(alone, projects[0]!)).toHaveLength(2);
});

it('moves a project between its new neighbours', () => {
  run(projects[0]!, 'Move down');
  expect(actions.moveProject).toHaveBeenLastCalledWith('p1', projects[1], projects[2]);
  run(projects[2]!, 'Move up');
  expect(actions.moveProject).toHaveBeenLastCalledWith('p3', projects[0], projects[1]);
});
