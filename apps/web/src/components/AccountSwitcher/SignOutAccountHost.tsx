import { useState } from 'react';
import { toast } from 'sonner';
import { accountLabel } from '@/components/AccountAvatar/AccountAvatar';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { signOutAccount } from '@/lib/accounts';
import { haptics } from '@/lib/haptics';
import { refreshAccounts, signOutRequest } from './deviceAccounts';
import { SignOutQuestion } from './SignOutQuestion';

/**
 * Asks before an account signs out, since that deletes its copy on the device and any change
 * that has not synced. It asks again if there are more of those once no tab can save any. It lives
 * with the shell, so the list that asked (the rail's popover, the phone's switcher) can close first:
 * on a phone it takes the drawer's page (ADR 0009).
 */
export function SignOutAccountHost() {
  const request = signOutRequest.use();
  const [leaving, setLeaving] = useState(false);
  const close = () => {
    if (!leaving) signOutRequest.set(null);
  };
  const title = request ? `Sign out ${accountLabel(request.account)}?` : 'Sign out?';

  async function signOut() {
    if (!request) return;
    haptics.warning();
    setLeaving(true);
    try {
      // Signing out the account in use loads the page again; any other just leaves the list.
      const unsent = await signOutAccount(request.account, request.pending);
      if (unsent) {
        haptics.toggle();
        signOutRequest.set({ account: request.account, again: true, ...unsent });
        return;
      }
      signOutRequest.set(null);
      refreshAccounts();
    } catch {
      toast.error('Could not finish signing out. Try again.');
    } finally {
      setLeaving(false);
    }
  }

  return (
    <ManagementSurface open={request !== null} title={title} fit onClose={close}>
      {request && (
        <SignOutQuestion loss={request} leaving={leaving} onCancel={close} onSignOut={signOut} />
      )}
    </ManagementSurface>
  );
}
