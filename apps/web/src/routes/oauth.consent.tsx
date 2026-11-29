import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { OauthConsent } from '@/components/OauthConsent/OauthConsent';
import { getAuthToken } from '@/lib/auth';
import { needsServerUrl } from '@/lib/serverUrl';

/**
 * Where the server sends a browser that an MCP client asked to sign in (ADR 0014). Outside the
 * app shell: deciding needs only the account, not its synced data.
 */
export const Route = createFileRoute('/oauth/consent')({
  validateSearch: z.object({ requestId: z.uuid().optional().catch(undefined) }),
  beforeLoad: ({ location }) => {
    const search = { redirect: location.href };
    if (needsServerUrl()) throw redirect({ to: '/setup', search });
    if (!getAuthToken()) throw redirect({ to: '/login', search });
  },
  component: ConsentPage,
});

function ConsentPage() {
  const { requestId } = Route.useSearch();
  return <OauthConsent key={requestId} requestId={requestId} />;
}
