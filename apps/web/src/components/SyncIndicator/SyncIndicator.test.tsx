import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dependants } from '@/lib/collections';
import { updateSyncStatus } from '@/lib/syncStatus';
import { discardQuestion, SyncIndicator } from './SyncIndicator';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn<() => Promise<void>>(),
  endExpiredSession: vi.fn(),
  discard: vi.fn<() => Promise<'discarded' | 'saved'>>(async () => 'discarded'),
  dependants: vi.fn<() => Dependants>(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
vi.mock('@/lib/leavePage', () => ({
  DraftOpenError: class DraftOpenError extends Error {},
  prepareToLeavePage: mocks.prepare,
}));
vi.mock('@/lib/collections', () => ({
  discardBlockedWrite: mocks.discard,
  dependantsOf: mocks.dependants,
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@/lib/auth', () => ({ endExpiredSession: mocks.endExpiredSession }));

const none: Dependants = { changes: 0, trimmed: 0, files: 0, hasOthers: false };
beforeEach(() => void mocks.dependants.mockReturnValue(none));
afterEach(() => {
  updateSyncStatus({
    pending: 0,
    offline: false,
    signedOut: false,
    sharedTab: false,
    incompatibility: null,
    blocked: null,
  });
  vi.clearAllMocks();
});

it('shows nothing while changes are reaching the server', () => {
  render(<SyncIndicator />);
  expect(screen.queryByRole('status')).toBeNull();
});

it('says how many changes are waiting while offline', () => {
  updateSyncStatus({ offline: true, pending: 2 });
  render(<SyncIndicator />);
  expect(screen.getByRole('status')).toHaveTextContent('Offline · 2 unsaved');
});

it('points to the tab that keeps the outbox', () => {
  updateSyncStatus({ offline: true, sharedTab: true });
  render(<SyncIndicator />);
  expect(screen.getByRole('status')).toHaveTextContent('Offline · use the other tab');
});

it('says which side needs updating when protocols differ', () => {
  updateSyncStatus({ incompatibility: 'client-too-old' });
  render(<SyncIndicator />);
  expect(screen.getByRole('status')).toHaveTextContent('Update the app to sync');
});

it('signs in again once writes are stored, keeping the unsaved count readable', async () => {
  mocks.prepare.mockResolvedValue();
  updateSyncStatus({ signedOut: true, pending: 1 });
  render(<SyncIndicator />);
  expect(screen.getByRole('status')).toHaveTextContent('Signed out · 1 unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
  await vi.waitFor(() => expect(mocks.endExpiredSession).toHaveBeenCalledOnce());
  expect(mocks.prepare).toHaveBeenCalledOnce();
});

it('stays while a draft is open or writes are still saving, and says why', async () => {
  const { DraftOpenError } = await import('@/lib/leavePage');
  mocks.prepare.mockRejectedValueOnce(new DraftOpenError('Close the open task or draft first.'));
  updateSyncStatus({ signedOut: true });
  render(<SyncIndicator />);
  const button = screen.getByRole('button', { name: 'Sign in again' });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('Close the open task or draft first.');
  expect(button).toBeEnabled();
  mocks.prepare.mockRejectedValueOnce(new Error('timeout'));
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('still being saved');
  expect(mocks.endExpiredSession).not.toHaveBeenCalled();
});

describe('a change that something in front of the server refuses', () => {
  const blocked = { id: 'write-1', label: 'Task “Bake rye”' };

  it('says which, and discards it only once confirmed', async () => {
    updateSyncStatus({ blocked, pending: 3 });
    render(<SyncIndicator />);
    expect(screen.getByRole('status')).toHaveTextContent('Blocked · 3 unsaved');
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByRole('dialog', { name: 'Blocked change' })).toHaveTextContent(
      'Task “Bake rye”',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    expect(mocks.discard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await vi.waitFor(() => expect(mocks.discard).toHaveBeenCalledExactlyOnceWith('write-1'));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  async function pressDiscard() {
    updateSyncStatus({ blocked, pending: 3 });
    render(<SyncIndicator />);
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  }

  it('says when it got through instead, and when it could not be discarded', async () => {
    mocks.discard.mockResolvedValueOnce('saved');
    await pressDiscard();
    await vi.waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('The change was saved', expect.anything()),
    );
    mocks.discard.mockRejectedValueOnce(new Error('Broken'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'The change could not be discarded',
        expect.anything(),
      ),
    );
  });

  it('counts what goes too, again as more is changed', async () => {
    mocks.dependants.mockReturnValue({ ...none, changes: 1 });
    updateSyncStatus({ blocked, pending: 2 });
    render(<SyncIndicator />);
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    expect(await screen.findByText(/and 1 change that needs it/)).toBeVisible();
    mocks.dependants.mockReturnValue({ ...none, changes: 2 });
    act(() => updateSyncStatus({ pending: 3 }));
    expect(await screen.findByText(/and 2 changes that need it/)).toBeVisible();
  });

  it.each<[Partial<Dependants>, string]>([
    [{}, 'Discard this change? It is undone here and cannot be brought back.'],
    [
      { changes: 3, files: 1, hasOthers: true },
      'Discard this change, and 3 changes and 1 file that need it? They are undone here and cannot be brought back. The other changes are then sent.',
    ],
    [
      { trimmed: 1, hasOthers: true },
      'Discard this change? It is undone here and cannot be brought back. 1 other change stays, without what it uses of this one. The other changes are then sent.',
    ],
  ])('asks in plain words (%j)', (dependants, question) => {
    expect(discardQuestion({ ...none, ...dependants })).toBe(question);
  });

  it('keeps a way to the details where there is no room for words', () => {
    updateSyncStatus({ blocked, pending: 1 });
    render(<SyncIndicator compact />);
    expect(screen.getByRole('status')).toHaveTextContent('Blocked · 1 unsaved');
    fireEvent.click(screen.getByRole('button', { name: 'Blocked change' }));
    expect(screen.getByRole('button', { name: 'Discard change…' })).toBeVisible();
  });

  it('gives way to being offline, which is why nothing is sent then', () => {
    updateSyncStatus({ blocked, offline: true, pending: 1 });
    render(<SyncIndicator />);
    expect(screen.getByRole('status')).toHaveTextContent('Offline · 1 unsaved');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
