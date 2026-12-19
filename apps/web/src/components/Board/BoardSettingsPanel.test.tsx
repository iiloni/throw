import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const media = vi.hoisted(() => ({ desktop: true, coarse: false }));

vi.mock('@/lib/media', () => ({
  useDesktop: () => media.desktop,
  useMedia: (query: string) => (query === '(pointer: coarse)' ? media.coarse : false),
}));
vi.mock('@/lib/theme', () => ({
  useThemePreference: () => ['system', vi.fn()] as const,
}));

import { BoardSettingsControls } from './BoardSettingsPanel';
import { setBoardSetting, storedDefaults, storedOverrides } from './boardSettings';
import { mockBoards } from './mockData';
import { type BoardActions, board, initialBoard } from './state';

beforeEach(() => {
  media.desktop = true;
  media.coarse = false;
});

it('shows Scrollbars on fine-pointer devices and hides it on coarse-pointer devices', () => {
  const { unmount } = render(<BoardSettingsControls includeTheme={false} />);
  expect(screen.getByRole('switch', { name: 'Scrollbars' })).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Column backgrounds' })).toBeInTheDocument();
  unmount();

  media.coarse = true;
  render(<BoardSettingsControls includeTheme={false} />);
  expect(screen.queryByRole('switch', { name: 'Scrollbars' })).not.toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Column backgrounds' })).toBeInTheDocument();
});

it('hides desktop-only column and rail settings on phone viewports', () => {
  media.desktop = false;
  media.coarse = true;
  render(<BoardSettingsControls includeTheme={false} />);
  expect(screen.queryByRole('switch', { name: 'Scrollbars' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Column backgrounds' })).not.toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Backlog' })).not.toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Subtasks as cards' })).toBeInTheDocument();
});

describe('on a project board', () => {
  beforeEach(() => {
    localStorage.clear();
    board.set({ ...initialBoard(mockBoards()), actions: {} as BoardActions });
  });
  const boardId = () => board.get().projectId;
  const cards = () => screen.getByRole('switch', { name: 'Subtasks as cards' });
  const caption = (label: string) =>
    screen
      .getByRole('switch', { name: label })
      .parentElement?.querySelector('[data-setting-source]')
      ?.getAttribute('data-setting-source');

  it('sets a setting for this board alone and resets it to the default', () => {
    render(<BoardSettingsControls includeTheme={false} />);
    expect(screen.getByRole('button', { name: 'This board' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(caption('Subtasks as cards')).toBe('default');
    expect(screen.getAllByText('Follows the default').length).toBeGreaterThan(1);
    // Scrollbars draws every scrollbar in the app, so only the default has it.
    expect(screen.queryByRole('switch', { name: 'Scrollbars' })).toBeNull();

    fireEvent.click(cards());
    expect(cards()).toHaveAttribute('aria-checked', 'true');
    expect(caption('Subtasks as cards')).toBe('board');
    expect(storedOverrides(boardId())).toEqual({ subtasksAsCards: true });
    expect(storedDefaults().subtasksAsCards).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Reset Subtasks as cards to the default' }));
    expect(cards()).toHaveAttribute('aria-checked', 'false');
    expect(caption('Subtasks as cards')).toBe('default');
    expect(storedOverrides(boardId())).toEqual({});
  });

  it('edits the default beside it, marking what this board sets for itself', () => {
    setBoardSetting(boardId(), 'zoneLabels', true);
    render(<BoardSettingsControls includeTheme={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Default' }));
    expect(screen.getByRole('switch', { name: 'Priority labels' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(caption('Priority labels')).toBe('board-owns');
    expect(caption('Subtasks as cards')).toBeUndefined();
    expect(screen.getByRole('switch', { name: 'Scrollbars' })).toBeInTheDocument();
    fireEvent.click(cards());
    expect(storedDefaults().subtasksAsCards).toBe(true);
    expect(storedOverrides(boardId())).toEqual({ zoneLabels: true });
    expect(screen.queryByRole('button', { name: 'Reset this board to the default' })).toBeNull();
  });

  it('resets every setting of this board at once, offered only while it sets one', () => {
    render(<BoardSettingsControls includeTheme={false} />);
    expect(screen.queryByRole('button', { name: 'Reset this board to the default' })).toBeNull();
    fireEvent.click(cards());
    fireEvent.click(screen.getByRole('button', { name: 'Full' }));
    expect(storedOverrides(boardId())).toEqual({ subtasksAsCards: true, heldColumn: 'full' });
    fireEvent.click(screen.getByRole('button', { name: 'Reset this board to the default' }));
    expect(storedOverrides(boardId())).toEqual({});
    expect(screen.queryByRole('button', { name: 'Reset this board to the default' })).toBeNull();
  });

  it('edits only the default where given no board, as Settings does', () => {
    render(<BoardSettingsControls includeTheme={false} boardId={null} />);
    expect(screen.queryByRole('button', { name: 'This board' })).toBeNull();
    fireEvent.click(cards());
    expect(storedDefaults().subtasksAsCards).toBe(true);
    expect(storedOverrides(boardId())).toEqual({});
  });
});
