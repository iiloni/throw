import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '@/lib/auth';

const ada: Account = { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' }, token: 'a' };
const bob: Account = { user: { id: 'bob', name: '', email: 'bob@example.com' }, token: 'b' };

const mocks = vi.hoisted(() => ({
  accounts: [] as Account[],
  switchAccount: vi.fn(),
  signOutAccount: vi.fn(),
  unsyncedChanges: vi.fn(),
  reorderAccounts: vi.fn(),
  blocked: vi.fn(() => false),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
vi.mock('@/lib/auth', () => ({
  getAccounts: () => mocks.accounts,
  getSignedInUser: () => mocks.accounts[0]?.user ?? null,
  reorderAccounts: mocks.reorderAccounts,
}));
vi.mock('@/lib/accounts', () => ({
  switchAccount: mocks.switchAccount,
  signOutAccount: mocks.signOutAccount,
  unsyncedChanges: mocks.unsyncedChanges,
}));
vi.mock('@/lib/useUpdateReloadBlocked', () => ({ isUpdateReloadBlocked: mocks.blocked }));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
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
    open && (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ),
}));

import { AccountSwitcher } from './AccountSwitcher';
import { SignOutAccountHost } from './SignOutAccountHost';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accounts = [ada, bob];
  mocks.blocked.mockReturnValue(false);
  mocks.unsyncedChanges.mockResolvedValue(0);
  mocks.signOutAccount.mockResolvedValue(null);
});

function renderSwitcher() {
  return render(
    <>
      <AccountSwitcher expanded />
      <SignOutAccountHost />
    </>,
  );
}

const avatar = () => screen.getByRole('button', { name: 'Account: Ada' });
const openList = () => fireEvent.click(avatar());

describe('AccountSwitcher', () => {
  it('holds what a short rail folds away, and says so beside how to swipe', () => {
    render(
      <AccountSwitcher
        expanded={false}
        marks={<span data-testid="mark" />}
        description="Quiet mode is on: webhooks are paused"
        menu={(close) => (
          <button type="button" onClick={close}>
            Settings
          </button>
        )}
      />,
    );
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(avatar()).toHaveAttribute(
      'aria-description',
      'Quiet mode is on: webhooks are paused. Swipe to switch accounts',
    );
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  });

  it('lists the signed-in accounts and marks the one in use', () => {
    renderSwitcher();
    openList();
    expect(screen.getByRole('button', { name: /^Ada\s*ada@example\.com$/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByRole('button', { name: 'bob@example.com' })).not.toHaveAttribute(
      'aria-current',
    );
    expect(screen.getByRole('link', { name: 'Add account' })).toHaveAttribute('href', '/login');
  });

  it('switches to the account that is picked', () => {
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'bob@example.com' }));
    expect(mocks.switchAccount).toHaveBeenCalledWith('bob');
  });

  it('does not switch away from an open draft', () => {
    mocks.blocked.mockReturnValue(true);
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'bob@example.com' }));
    expect(mocks.switchAccount).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(
      'Close the open task or draft before switching accounts.',
    );
  });

  it('asks, then signs another account out and drops it from the list', async () => {
    mocks.signOutAccount.mockImplementation(async () => {
      mocks.accounts = [ada];
      return null;
    });
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(await screen.findByRole('dialog', { name: 'Sign out bob@example.com?' })).toBeVisible();
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutAccount).toHaveBeenCalledWith(bob, 0));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    openList();
    expect(screen.queryByRole('button', { name: 'bob@example.com' })).not.toBeInTheDocument();
  });

  it.each([
    [2, 'There are new changes. Signing out deletes 2 changes that have not reached the server.'],
    [
      null,
      'This device could not be checked for changes that have not reached the server. Signing out deletes any there are.',
    ],
  ])('asks again when there are %s by then, and not at a double click', async (pending, text) => {
    mocks.unsyncedChanges.mockResolvedValue(1);
    mocks.signOutAccount.mockResolvedValueOnce({ pending });
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    const confirm = await screen.findByRole('dialog', { name: 'Sign out bob@example.com?' });
    const signOut = screen.getByRole('button', { name: 'Sign out' });
    fireEvent.click(signOut);
    await waitFor(() => expect(confirm).toHaveTextContent(text));
    // The same dialog, which has stayed open.
    expect(confirm).toBeInTheDocument();
    fireEvent.click(signOut);
    expect(mocks.signOutAccount).toHaveBeenCalledExactlyOnceWith(bob, 1);
    await waitFor(() => expect(signOut).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(signOut);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.signOutAccount).toHaveBeenLastCalledWith(bob, pending);
  });

  it('keeps the account when signing out is cancelled', async () => {
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    await screen.findByRole('dialog', { name: 'Sign out bob@example.com?' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
  });

  it('asks when it cannot tell whether changes have synced', async () => {
    mocks.unsyncedChanges.mockRejectedValueOnce(new Error('Outbox unavailable'));
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(await screen.findByText(/could not be checked/)).toBeInTheDocument();
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
  });

  it('warns about changes that have not synced', async () => {
    mocks.unsyncedChanges.mockResolvedValue(2);
    renderSwitcher();
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(
      await screen.findByText('Signing out deletes 2 changes that have not reached the server.'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutAccount).toHaveBeenCalledWith(bob, 2));
  });

  it('moves an account with the arrow keys and saves the order', () => {
    mocks.reorderAccounts.mockImplementation((ids: string[]) => {
      mocks.accounts = ids.map((id) => (id === 'ada' ? ada : bob));
    });
    renderSwitcher();
    openList();
    const items = () => screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items()).toEqual(['AAdaada@example.com', 'Bbob@example.com']);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move ada@example.com' }), {
      key: 'ArrowDown',
    });
    expect(mocks.reorderAccounts).toHaveBeenCalledWith(['bob', 'ada']);
    expect(items()).toEqual(['Bbob@example.com', 'AAdaada@example.com']);
    // Already last: nothing to save.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move ada@example.com' }), {
      key: 'ArrowDown',
    });
    expect(mocks.reorderAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.switchAccount).not.toHaveBeenCalled();
  });

  it('offers no reordering with one account', () => {
    mocks.accounts = [ada];
    renderSwitcher();
    openList();
    expect(screen.queryByRole('button', { name: /^Move / })).not.toBeInTheDocument();
  });

  it('switches to the next account with a swipe across the avatar, without opening the list', () => {
    renderSwitcher();
    const button = avatar();
    act(() => {
      fireEvent.pointerDown(button, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(button, { pointerId: 1, clientX: 10, clientY: -20 });
      fireEvent.pointerUp(button, { pointerId: 1, clientX: 10, clientY: -20 });
      fireEvent.click(button);
    });
    expect(mocks.switchAccount).toHaveBeenCalledWith('bob');
    expect(screen.queryByRole('list', { name: 'Accounts' })).not.toBeInTheDocument();
  });

  it('stays on the account when a swipe is let go short of switching', () => {
    renderSwitcher();
    const button = avatar();
    act(() => {
      fireEvent.pointerDown(button, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(button, { pointerId: 1, clientX: 20, clientY: 10 });
      fireEvent.pointerUp(button, { pointerId: 1, clientX: 20, clientY: 10 });
    });
    expect(mocks.switchAccount).not.toHaveBeenCalled();
  });

  it('shows nothing when nobody is signed in', () => {
    mocks.accounts = [];
    const { container } = render(<AccountSwitcher expanded />);
    expect(container).toBeEmptyDOMElement();
  });
});
