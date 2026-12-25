import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Project, Workspace } from '@throw/shared';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  renameWorkspace: vi.fn(),
  setWorkspaceInstructions: vi.fn(),
  moveWorkspace: vi.fn(),
}));
const projectActions = vi.hoisted(() => ({ moveProject: vi.fn() }));
vi.mock('@/lib/workspaces', () => actions);
vi.mock('@/lib/projects', () => projectActions);
vi.mock('@/lib/compatibility', () => ({
  useMcpInstructionWritesSupport: () => true,
  useMcpSettingWritesSupport: () => true,
  useInstructionsSupport: () => true,
}));
vi.mock('@/components/ManagementSurface/ManagementSurface', () => ({
  ManagementSurface: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));

import { WorkspaceSettings } from './WorkspaceSettings';

beforeEach(() => {
  for (const action of [...Object.values(actions), ...Object.values(projectActions)])
    action.mockReset();
});

const personal: Workspace = { id: 'w1', name: 'Personal', position: 'a0', instructions: null };
const studio: Workspace = { id: 'w2', name: 'Studio', position: 'a1', instructions: null };
const project = (id: string, name: string, position: string): Project => ({
  id,
  workspaceId: 'w1',
  name,
  color: 'teal',
  icon: null,
  position,
  key: null,
  priorityNames: ['', '', '', '', ''],
  deletedAt: null,
});
const kitchen = project('p1', 'Kitchen', 'a0');
const garden = project('p2', 'Garden', 'a1');
const shed = project('p3', 'Shed', 'a2');

function show({
  workspaces = [personal],
  projects = [] as Project[],
  trashed = 0,
  onDelete = vi.fn(),
} = {}) {
  const view = render(
    <WorkspaceSettings
      workspace={personal}
      workspaces={workspaces}
      projects={projects}
      trashed={trashed}
      onDelete={onDelete}
    />,
  );
  return { ...view, onDelete };
}
const name = () => screen.getByLabelText('Workspace name');
const type = (value: string) => fireEvent.change(name(), { target: { value } });

it('saves the name once when it is left, entered, or the page goes', () => {
  const { unmount } = show();
  type('Studio');
  fireEvent.blur(name());
  expect(actions.renameWorkspace).toHaveBeenCalledExactlyOnceWith('w1', 'Studio');
  type('Workshop');
  unmount();
  expect(actions.renameWorkspace).toHaveBeenCalledTimes(2);
  expect(actions.renameWorkspace).toHaveBeenLastCalledWith('w1', 'Workshop');
});

it('keeps the saved name on Escape, and when it is left empty', () => {
  const { unmount } = show();
  type('Studio');
  fireEvent.keyDown(name(), { key: 'Escape' });
  expect(name()).toHaveValue('Personal');
  type('  ');
  unmount();
  expect(actions.renameWorkspace).not.toHaveBeenCalled();
});

it('saves the workspace’s instructions', () => {
  show();
  const field = screen.getByRole('textbox', { name: 'Instructions for AI agents' });
  fireEvent.change(field, { target: { value: 'Ship daily.' } });
  fireEvent.blur(field);
  expect(actions.setWorkspaceInstructions).toHaveBeenCalledExactlyOnceWith('w1', 'Ship daily.');
});

it('offers ordering only where there is something to order', () => {
  show({ projects: [kitchen] });
  expect(screen.queryByRole('list', { name: 'Project order' })).toBeNull();
  expect(screen.queryByRole('list', { name: 'Workspace order' })).toBeNull();
});

it('moves a project with the arrow keys on its handle, between its new neighbours', () => {
  show({ projects: [kitchen, garden, shed] });
  const list = screen.getByRole('list', { name: 'Project order' });
  expect(
    within(list)
      .getAllByRole('listitem')
      .map((row) => row.textContent),
  ).toEqual(['Kitchen', 'Garden', 'Shed']);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Shed' }), { key: 'ArrowUp' });
  expect(projectActions.moveProject).toHaveBeenCalledExactlyOnceWith('p3', kitchen, garden);
  // Held in its new place until the write reaches the collection.
  expect(
    within(list)
      .getAllByRole('listitem')
      .map((row) => row.textContent),
  ).toEqual(['Kitchen', 'Shed', 'Garden']);
  // The first row has nowhere further up to go.
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Kitchen' }), { key: 'ArrowUp' });
  expect(projectActions.moveProject).toHaveBeenCalledTimes(1);
});

it('moves workspaces, marking the one these settings are for', () => {
  show({ workspaces: [personal, studio] });
  const list = screen.getByRole('list', { name: 'Workspace order' });
  expect(within(list).getByText('This workspace')).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Personal' }), {
    key: 'ArrowDown',
  });
  expect(actions.moveWorkspace).toHaveBeenCalledExactlyOnceWith('w1', studio, null);
});

it('deletes the workspace only once its name is typed', () => {
  const { onDelete } = show({ projects: [kitchen, garden], trashed: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' }));
  const dialog = screen.getByRole('dialog', { name: 'Delete Personal?' });
  expect(dialog).toHaveTextContent('its 3 projects');
  expect(dialog).toHaveTextContent('can’t be undone');
  const confirm = within(dialog).getByRole('button', { name: 'Delete workspace' });
  expect(confirm).toBeDisabled();
  const field = within(dialog).getByLabelText('Type “Personal” to confirm');
  fireEvent.change(field, { target: { value: 'Persona' } });
  expect(confirm).toBeDisabled();
  fireEvent.change(field, { target: { value: 'Personal' } });
  fireEvent.click(confirm);
  expect(onDelete).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the workspace when the deletion is cancelled, and forgets what was typed', () => {
  const { onDelete } = show();
  fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' }));
  const dialog = screen.getByRole('dialog', { name: 'Delete Personal?' });
  // The last workspace says what comes after it.
  expect(dialog).toHaveTextContent('asked to create a new workspace');
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Personal' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Keep workspace' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' }));
  expect(screen.getByRole('textbox', { name: 'Type “Personal” to confirm' })).toHaveValue('');
  expect(onDelete).not.toHaveBeenCalled();
});
