import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({ renameWorkspace: vi.fn(), setWorkspaceInstructions: vi.fn() }));
vi.mock('@/lib/workspaces', () => actions);
vi.mock('@/lib/compatibility', () => ({ useInstructionsSupport: () => true }));

import { WorkspaceSettings } from './WorkspaceSettings';

beforeEach(() => {
  for (const action of Object.values(actions)) action.mockReset();
});

const show = () =>
  render(
    <WorkspaceSettings
      workspace={{ id: 'w1', name: 'Personal', position: 'a0', instructions: null }}
    />,
  );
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
