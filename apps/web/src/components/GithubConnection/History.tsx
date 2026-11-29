import type { GithubBackfillResult, GithubConnection } from '@throw/shared';
import { History, RefreshCw } from 'lucide-react';
import { useContext } from 'react';
import { Collapse } from '@/components/Collapse/Collapse';
import { SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { type GithubBackfill, GithubConnectionContext } from '@/lib/githubSettings';
import { haptics } from '@/lib/haptics';

const count = new Intl.NumberFormat();
const plural = (value: number, one: string, many = `${one}s`) =>
  `${count.format(value)} ${value === 1 ? one : many}`;

function summaryOf(result: GithubBackfillResult) {
  const changes = [
    result.linksAdded > 0 && `${plural(result.linksAdded, 'link')} added`,
    result.linksUpdated > 0 && `${plural(result.linksUpdated, 'link')} updated`,
    result.releasesSynced > 0 && `${plural(result.releasesSynced, 'release')} synced`,
    result.bindingsAdded > 0 && `${plural(result.bindingsAdded, 'task')} matched to a release`,
  ].filter((change) => change !== false);
  return changes.length > 0 ? `${changes.join(', ')}.` : 'Nothing new to add.';
}

function Outcome({ run }: { run: GithubBackfill }) {
  if (run.status === 'failed')
    return <p className="break-words text-destructive text-sm">{run.message}</p>;
  if (run.status === 'running')
    return (
      <p className="text-muted-foreground text-sm">
        Reading pull requests and releases from GitHub. This can take a minute.
      </p>
    );
  return (
    <div className="flex flex-col gap-0.5" data-testid="github-history-result">
      <p className="font-medium">History synced</p>
      <p className="text-muted-foreground text-sm">
        {summaryOf(run.result)} {plural(run.result.prsScanned, 'pull request')} read.
      </p>
      {run.result.truncated && (
        <p className="mt-1 text-muted-foreground text-xs">
          GitHub has more history than one sync reads, so some older pull requests or releases may
          be missing.
        </p>
      )}
    </div>
  );
}

/** Imports the repository's pull requests and releases from before the connection (ADR 0017). */
export function GithubHistory({
  connection,
  onAddToken,
}: {
  connection: GithubConnection;
  onAddToken: () => void;
}) {
  const settings = useContext(GithubConnectionContext)!;
  // Absent from a server older than the import.
  if (connection.canBackfill === undefined) return null;

  const { backfill } = settings;
  const own =
    backfill?.createdAt === connection.createdAt && backfill.repository === connection.repository
      ? backfill
      : null;
  const running = own?.status === 'running';
  // What an earlier sync did says nothing about a connection that cannot sync now.
  const run = running || connection.canBackfill ? own : null;

  return (
    <SettingsSection
      title="History"
      description="Syncing moves no tasks, adds nothing to their history and notifies no one. It is safe to run again."
    >
      <div>
        <div className="flex min-h-14 items-center gap-3 px-4 py-3">
          <History className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium">Sync past PRs & releases</p>
            <p className="text-muted-foreground text-sm">
              {connection.canBackfill || running
                ? 'Link tasks to pull requests from before this connection, and to the releases that shipped them.'
                : connection.hasToken
                  ? 'Turn on Receive deliveries to sync.'
                  : `Needs a read-only GitHub access token for the repository’s contents and pull requests${connection.enabled ? '.' : ', and Receive deliveries turned on.'}`}
            </p>
          </div>
          {connection.canBackfill || running ? (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 rounded-xl bg-foreground/[0.06] hover:bg-foreground/[0.09]"
              disabled={running}
              onClick={async () => {
                haptics.toggle();
                if (await settings.startBackfill(connection)) haptics.success();
              }}
            >
              <RefreshCw
                className={running ? 'animate-spin motion-reduce:animate-none' : undefined}
                aria-hidden
              />
              {running ? 'Syncing…' : 'Sync now'}
            </Button>
          ) : (
            !connection.hasToken && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 shrink-0"
                onClick={onAddToken}
              >
                Add token
              </Button>
            )
          )}
        </div>
        <div role={run?.status === 'failed' ? 'alert' : 'status'}>
          <Collapse open={run !== null} contentKey={run?.status}>
            <div className="border-foreground/[0.06] border-t px-4 py-3.5">
              {run && <Outcome run={run} />}
            </div>
          </Collapse>
        </div>
      </div>
    </SettingsSection>
  );
}
