import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { updateSyncStatus } from '@/lib/syncStatus';
import { SyncingAnnouncement, SyncingPill } from './SyncingPill';

const { shown } = await vi.hoisted(async () => {
  const { createStore } = await import('@/lib/store');
  return { shown: createStore(false) };
});
vi.mock('@/lib/catchUp', () => ({ catchUp: { useShown: shown.use } }));

const quiet = {
  pending: 0,
  offline: false,
  signedOut: false,
  incompatibility: null,
  blocked: null,
};
beforeEach(() => shown.set(true));
afterEach(() => act(() => updateSyncStatus(quiet)));

it('says so without being a live region', () => {
  render(<SyncingPill />);
  expect(screen.getByText('Syncing…')).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps its words for the shut rail', () => {
  render(<SyncingPill compact />);
  expect(screen.getByTitle('Syncing…')).toHaveTextContent('Syncing…');
});

it.each([
  ['a change of the user’s own', { pending: 1 }],
  ['being offline', { offline: true }],
  ['being signed out', { signedOut: true }],
  ['an update', { incompatibility: 'client-too-old' as const }],
  ['a blocked change', { blocked: { id: 'write-1', label: 'Task' } }],
])('gives way at once to %s', (_, status) => {
  render(<SyncingPill />);
  act(() => updateSyncStatus(status));
  expect(screen.queryByText('Syncing…')).toBeNull();
  act(() => updateSyncStatus(quiet));
  expect(screen.getByText('Syncing…')).toBeInTheDocument();
});

it('is announced politely, and only the first time', () => {
  const { container } = render(<SyncingAnnouncement />);
  const region = container.querySelector('[aria-live="polite"]');
  expect(region).toHaveTextContent('Syncing. Newer changes may still arrive.');
  act(() => shown.set(false));
  expect(region).toBeEmptyDOMElement();
  act(() => shown.set(true));
  expect(region).toBeEmptyDOMElement();
});
