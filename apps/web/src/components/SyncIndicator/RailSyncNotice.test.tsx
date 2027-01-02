import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { type SyncStatus, updateSyncStatus } from '@/lib/syncStatus';
import { RailSyncNotice } from './RailSyncNotice';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn<() => Promise<void>>(),
  endExpiredSession: vi.fn(),
}));
vi.mock('@/lib/leavePage', () => ({
  DraftOpenError: class DraftOpenError extends Error {},
  prepareToLeavePage: mocks.prepare,
}));
vi.mock('@/lib/collections', () => ({
  discardBlockedWrite: vi.fn(),
  dependantsOf: () => ({ changes: 0, trimmed: 0, files: 0, hasOthers: false }),
}));
vi.mock('@/lib/auth', () => ({ endExpiredSession: mocks.endExpiredSession }));

const calm: SyncStatus = {
  pending: 0,
  offline: false,
  signedOut: false,
  sharedTab: false,
  incompatibility: null,
  blocked: null,
};
afterEach(() => {
  act(() => updateSyncStatus(calm));
  vi.clearAllMocks();
});

it.each<[string, Partial<SyncStatus>, RegExp]>([
  ['Offline · 3 unsaved', { offline: true }, /sent once it can/],
  ['Offline · use the other tab · 3 unsaved', { offline: true, sharedTab: true }, /Another tab/],
  ['Saving…', {}, /on their way/],
  ['Update the app to sync · 3 unsaved', { incompatibility: 'client-too-old' }, /newer version/],
  ['Update the server to sync · 3 unsaved', { incompatibility: 'server-too-old' }, /newer version/],
])('says "%s" in full, and what it means once pressed in the shut rail', (text, status, means) => {
  updateSyncStatus({ ...calm, pending: 3, ...status });
  render(<RailSyncNotice expanded={false} />);
  expect(screen.getByRole('status')).toHaveTextContent(text);
  fireEvent.click(screen.getByRole('button', { name: text }));
  expect(screen.getByRole('dialog', { name: text })).toHaveTextContent(means);
});

it('keeps a way to a blocked change', () => {
  updateSyncStatus({ blocked: { id: 'write-1', label: 'Task “Bake rye”' }, pending: 1 });
  render(<RailSyncNotice expanded={false} />);
  expect(screen.getByRole('status')).toHaveTextContent('Blocked · 1 unsaved');
  fireEvent.click(screen.getByRole('button', { name: 'Blocked change' }));
  expect(screen.getByRole('button', { name: 'Discard change…' })).toBeVisible();
});

it('signs in again from the shut rail, and says there why it has to wait', async () => {
  mocks.prepare.mockRejectedValueOnce(new Error('timeout'));
  updateSyncStatus({ signedOut: true, pending: 3 });
  render(<RailSyncNotice expanded={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Signed out · 3 unsaved' }));
  expect(mocks.prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('still being saved');
  mocks.prepare.mockResolvedValueOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
  await vi.waitFor(() => expect(mocks.endExpiredSession).toHaveBeenCalledOnce());
});

it('signs in again straight from the open rail, unless that has to wait', async () => {
  mocks.prepare.mockRejectedValueOnce(new Error('timeout'));
  updateSyncStatus({ signedOut: true, pending: 3 });
  render(<RailSyncNotice expanded />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('still being saved');
  expect(screen.getByRole('dialog', { name: 'Signed out · 3 unsaved' })).toBeVisible();
});

it('does not open for a notice that comes later', () => {
  updateSyncStatus({ offline: true });
  render(<RailSyncNotice expanded={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Offline' }));
  act(() => updateSyncStatus(calm));
  expect(screen.queryByRole('button')).toBeNull();
  act(() => updateSyncStatus({ offline: true }));
  expect(screen.getByRole('button', { name: 'Offline' })).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
});
