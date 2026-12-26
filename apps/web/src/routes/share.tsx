import { createFileRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { getAuthToken, pagePath } from '@/lib/auth';
import { claimWebShare } from '@/lib/shareClaims';
import { shareErrorMessage, shareErrorSchema } from '@/lib/shareInbox';

/**
 * Where the installed web app's share target lands (ADR 0026). The service worker has kept the
 * share. This page settles whose it is and leaves for the app, which opens it. It only shows
 * when there is nothing to open.
 */
export const Route = createFileRoute('/share')({
  validateSearch: z.object({
    id: z.uuid({ version: 'v7' }).optional().catch(undefined),
    error: shareErrorSchema.optional().catch(undefined),
  }),
  beforeLoad: async ({ search: { id, error }, location }) => {
    if (error || !id) return { problem: shareErrorMessage[error ?? 'empty'] };
    const claim = await claimWebShare(id).catch(() => 'failed' as const);
    if (claim === 'failed') return { problem: shareErrorMessage.storage };
    if (claim === 'gone')
      return { problem: 'This share is no longer on this device. Share it again.' };
    if (claim === 'other') return { problem: 'This was shared into another account.' };
    if (!getAuthToken()) throw redirect({ to: '/login', search: { redirect: location.href } });
    throw redirect({ to: '/', replace: true });
  },
  component: ShareProblem,
});

function ShareProblem() {
  const { problem } = Route.useRouteContext();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="font-display font-bold text-2xl">Nothing to add</h1>
      <p className="max-w-md text-muted-foreground">{problem}</p>
      <Button variant="outline" asChild>
        <a href={pagePath('/')}>Back to Throw</a>
      </Button>
    </main>
  );
}
