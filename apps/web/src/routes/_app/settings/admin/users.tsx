import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useCallback, useState } from 'react';
import { UserInvites } from '@/components/UserInvites/UserInvites';
import { UserManagement } from '@/components/UserManagement/UserManagement';
import { authClient } from '@/lib/auth';

export const Route = createFileRoute('/_app/settings/admin/users')({ component: Users });

function Users() {
  const navigate = useNavigate();
  const { data, refetch } = authClient.useSession();
  // The server has stopped treating this account as its admin: fetch the session again so the
  // admin pages stop being listed, and leave for one this account can open.
  const accessDenied = useCallback(() => {
    void refetch();
    void navigate({ to: '/settings/general', replace: true });
  }, [navigate, refetch]);
  const [invitesEnded, setInvitesEnded] = useState(0);
  return (
    <div className="flex flex-col gap-8">
      <UserManagement
        currentUserId={data?.user.id ?? ''}
        onAccessDenied={accessDenied}
        onInvitesEnded={() => setInvitesEnded((count) => count + 1)}
      />
      {/* Read again from the server once some of them ended. */}
      <UserInvites key={invitesEnded} onAccessDenied={accessDenied} />
    </div>
  );
}
