import { createFileRoute } from '@tanstack/react-router';
import { inviteFromText } from '@throw/shared';
import { type FormEvent, useState } from 'react';
import { BrandLockup } from '@/components/BrandLockup/BrandLockup';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { pagePath } from '@/lib/auth';
import { authRedirectSearchSchema, authReturnTo } from '@/lib/authRedirect';
import { setServerUrl } from '@/lib/serverUrl';

/** First-run screen for the Android app: which Throw server to connect to. */
export const Route = createFileRoute('/setup')({
  validateSearch: authRedirectSearchSchema,
  component: SetupPage,
});

function SetupPage() {
  const { redirect } = Route.useSearch();
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = String(new FormData(event.currentTarget).get('url')).trim();
    try {
      const response = await fetch(new URL('/api/health', url));
      if (!response.ok) throw new Error();
    } catch {
      setError('Could not reach a Throw server at that address.');
      return;
    }
    setServerUrl(url);
    // An invite link names its server, so pasting it here also opens its sign-up.
    const invite = url.includes('#') ? inviteFromText(url) : null;
    // Reload so the auth client and sync pick up the new server.
    window.location.assign(
      pagePath(
        authReturnTo(
          redirect ? `/login?${new URLSearchParams({ redirect })}` : '/login',
          invite ? `#invite=${invite}` : window.location.hash,
        ),
      ),
    );
  }

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 p-4">
      <h1>
        <BrandLockup orientation="stacked" iconSize={96} />
      </h1>
      <form
        onSubmit={submit}
        className="flex w-full max-w-sm flex-col gap-3 rounded-3xl border bg-card p-6"
      >
        <h2 className="font-display font-bold text-2xl">Connect to your server</h2>
        <Input
          name="url"
          type="url"
          required
          placeholder="https://throw.example.com"
          aria-label="Server URL"
        />
        <p className="text-muted-foreground text-sm">Or paste an invite link you were sent.</p>
        {error && <p className="text-destructive text-sm">{error}</p>}
        <Button type="submit">Connect</Button>
      </form>
    </main>
  );
}
