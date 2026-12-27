import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  changeAccountName: vi.fn(),
  changePassword: vi.fn(),
  signOut: vi.fn(),
  unsyncedChanges: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authClient: { changePassword: auth.changePassword },
  changeAccountName: auth.changeAccountName,
  getSignedInUser: () => ({ id: 'user-1', name: 'Old Name', email: 'old@example.com' }),
}));
vi.mock('@/lib/accounts', () => ({
  signOutCurrentAccount: auth.signOut,
  unsyncedChanges: auth.unsyncedChanges,
}));
vi.mock('@/lib/syncStatus', () => ({ updateSyncStatus: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn() } }));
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
    open && (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ),
}));

import { ChangeName, ChangePassword, SignOut } from './AccountSettings';

beforeEach(() => {
  for (const mock of Object.values(auth)) mock.mockReset();
});

it('rejects a blank name, keeps a failed draft and closes once saved', async () => {
  const onChanged = vi.fn();
  render(<ChangeName name="Old Name" onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change name' }));
  const field = screen.getByLabelText('Name');
  fireEvent.change(field, { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a name');
  expect(auth.changeAccountName).not.toHaveBeenCalled();

  auth.changeAccountName.mockResolvedValueOnce({ error: { message: 'Session expired' } });
  fireEvent.change(field, { target: { value: '  New Name ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Session expired');
  expect(screen.getByLabelText('Name')).toHaveValue('  New Name ');

  auth.changeAccountName.mockResolvedValueOnce({ error: null });
  fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(auth.changeAccountName).toHaveBeenLastCalledWith('New Name');
  expect(onChanged).toHaveBeenCalledOnce();
});

it('checks the new password before sending it and signs other devices out', async () => {
  render(<ChangePassword />);
  fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-pass' } });
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'short' } });
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'short' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }));
  expect(screen.getByRole('alert')).toHaveTextContent('between 8 and 128');

  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'new-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }));
  expect(screen.getByRole('alert')).toHaveTextContent('do not match');
  expect(auth.changePassword).not.toHaveBeenCalled();

  auth.changePassword.mockResolvedValueOnce({ error: null });
  fireEvent.change(screen.getByLabelText('Confirm new password'), {
    target: { value: 'new-password' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save password' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(auth.changePassword).toHaveBeenCalledWith({
    currentPassword: 'old-pass',
    newPassword: 'new-password',
    revokeOtherSessions: true,
  });
});

it('asks before signing out over unsaved changes, and not otherwise', async () => {
  auth.unsyncedChanges.mockResolvedValue(2);
  render(<SignOut />);
  const button = screen.getByRole('button', { name: 'Sign out' });
  fireEvent.click(button);
  // Disabled, it would lose the focus that the question returns to it.
  expect(button).toBeEnabled();
  const dialog = await screen.findByRole('dialog', { name: 'Sign out?' });
  expect(dialog).toHaveTextContent('deletes 2 changes');
  expect(auth.signOut).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  auth.unsyncedChanges.mockResolvedValue(0);
  auth.signOut.mockResolvedValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await waitFor(() => expect(auth.signOut).toHaveBeenCalledExactlyOnceWith(0));
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeDisabled();
});

it.each([
  ['nothing was asked, since there were none', 0],
  ['it was confirmed with fewer', 2],
])('asks when there are more changes by then: %s', async (_, before) => {
  auth.unsyncedChanges.mockResolvedValue(before);
  auth.signOut.mockResolvedValueOnce({ pending: 3 }).mockResolvedValueOnce(null);
  render(<SignOut />);
  const button = screen.getByRole('button', { name: 'Sign out' });
  fireEvent.click(button);
  if (before > 0) {
    const dialog = await screen.findByRole('dialog', { name: 'Sign out?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
  }
  const text =
    'There are new changes. Signing out deletes 3 changes that have not reached the server.';
  await screen.findByText(text);
  expect(auth.signOut).toHaveBeenCalledExactlyOnceWith(before);
  const dialog = screen.getByRole('dialog', { name: 'Sign out?' });
  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  const confirm = within(dialog).getByRole('button', { name: 'Sign out' });
  // Not at the second click of a double click.
  expect(confirm).toBeDisabled();
  // A surface that opens for this takes the focus a moment later.
  await waitFor(() => expect(cancel).toHaveFocus());
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(cancel).toHaveFocus();
  fireEvent.click(confirm);
  await waitFor(() => expect(auth.signOut).toHaveBeenLastCalledWith(3));
  expect(auth.signOut).toHaveBeenCalledTimes(2);
});

it('asks before signing out when it cannot tell whether changes are unsaved', async () => {
  auth.unsyncedChanges.mockRejectedValue(new Error('Outbox unavailable'));
  render(<SignOut />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('dialog', { name: 'Sign out?' })).toHaveTextContent(
    'could not be checked',
  );
  expect(auth.signOut).not.toHaveBeenCalled();
});
