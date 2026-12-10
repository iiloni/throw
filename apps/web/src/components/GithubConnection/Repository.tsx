import type {
  GithubAuthMode,
  GithubDelivery,
  UpdateGithubRepositoryConnection,
} from '@throw/shared';
import { ArrowUpRight, FolderGit2, RefreshCw, Webhook } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useState } from 'react';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { EditRepository, type RepositoryFields } from './ConnectionForms';
import { CONTENT_TYPE, CopyField } from './WebhookSetup';

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const OUTCOMES = {
  ok: { label: 'Received', color: 'green' },
  ignored: { label: 'Ignored', color: undefined },
  error: { label: 'Refused', color: 'red' },
} as const;

/** A quiet pill for how GitHub's last delivery went. */
export function DeliveryPill({ status }: { status: GithubDelivery['status'] }) {
  const outcome = OUTCOMES[status];
  return (
    <span
      data-color={outcome.color}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium text-xs',
        outcome.color ? 'bg-tint text-tint-accent' : 'bg-foreground/[0.08] text-muted-foreground',
      )}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {outcome.label}
    </span>
  );
}

/** What GitHub last sent: how it went, the event, when, and why. */
function LastDelivery({
  delivery,
  onRefresh,
}: {
  delivery: GithubDelivery | null;
  onRefresh: () => void;
}) {
  const body = !delivery ? (
    <>
      <p role="status" className="font-medium">
        No deliveries yet
      </p>
      <p className="text-muted-foreground text-sm">
        GitHub sends a ping as soon as the webhook is saved.
      </p>
    </>
  ) : (
    <>
      <p role="status" className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <DeliveryPill status={delivery.status} />{' '}
        <span className="font-medium font-mono text-sm">{delivery.event ?? 'delivery'}</span>
        <span className="sr-only"> · </span>
        <time dateTime={delivery.at} className="text-muted-foreground text-sm">
          {when.format(new Date(delivery.at))}
        </time>
      </p>
      {delivery.detail && (
        <p
          className={cn(
            'break-words text-sm',
            delivery.status === 'error' ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {delivery.detail}
        </p>
      )}
      {delivery.id && (
        <p className="break-all font-mono text-[0.6875rem] text-muted-foreground/80">
          {delivery.id}
        </p>
      )}
    </>
  );
  return (
    <div className="flex items-start gap-3 px-4 py-3.5" data-testid="github-last-delivery">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-muted-foreground text-xs">Last delivery</p>
        {body}
      </div>
      <RefreshButton onRefresh={onRefresh} />
    </div>
  );
}

function RefreshButton({ onRefresh }: { onRefresh: () => void }) {
  const [turns, setTurns] = useState(0);
  const reduced = useReducedMotion();
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="-my-1 size-11 shrink-0 rounded-full"
      aria-label="Check for new deliveries"
      onClick={() => {
        haptics.toggle();
        setTurns((count) => count + 1);
        onRefresh();
      }}
    >
      <motion.span
        className="flex"
        animate={{ rotate: reduced ? 0 : turns * 360 }}
        transition={springs.smooth}
      >
        <RefreshCw aria-hidden />
      </motion.span>
    </Button>
  );
}

export const accessLabel = (mode: GithubAuthMode) =>
  mode === 'token' ? 'Webhook and access token' : 'Webhook only';

/** Reads the page's repositories again on return, for deliveries GitHub made meanwhile. */
export function useRefreshOnFocus(refresh: (() => void) | undefined) {
  useEffect(() => {
    if (!refresh) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);
}

/** What one repository does to the workspace: the actions a section offers on it. */
export type RepositoryActions = {
  update: (changes: UpdateGithubRepositoryConnection) => Promise<void>;
  rotateSecret: () => Promise<void>;
  rotateUrl: () => Promise<void>;
  refresh: () => void;
};

type Surface = 'edit' | 'token' | 'webhook' | 'secret' | 'url';

/**
 * One repository of the workspace, as both settings pages show it: its name and access (with
 * Edit), its switch, what GitHub last sent and its webhook's values. `children` add rows of the
 * page's own after the last delivery, and `footer` the row that removes it from there.
 * `addToken` opens the editor at the token, for a row that needs one.
 */
export function RepositorySection({
  connection,
  actions,
  shared = false,
  description,
  footer,
  children,
}: {
  connection: RepositoryFields;
  actions: RepositoryActions;
  /** Other projects follow it, so changes reach them too. */
  shared?: boolean;
  description?: ReactNode;
  footer?: ReactNode;
  children?: (addToken: () => void) => ReactNode;
}) {
  const [surface, setSurface] = useState<Surface | null>(null);
  const [toggling, setToggling] = useState(false);
  const [error, setError] = useState('');
  const close = () => setSurface(null);

  async function toggle(enabled: boolean) {
    setToggling(true);
    setError('');
    try {
      await actions.update({ enabled });
    } catch {
      setError(`Could not turn ${connection.repository} ${enabled ? 'on' : 'off'}. Try again.`);
    } finally {
      setToggling(false);
    }
  }

  return (
    <>
      <SettingsSection
        title={connection.repository}
        icon={<FolderGit2 className="size-4 shrink-0" aria-hidden />}
        description={description}
        action={
          <Button
            type="button"
            variant="ghost"
            className="-my-2 min-h-9 px-2"
            aria-label={`Edit ${connection.repository}`}
            onClick={() => setSurface('edit')}
          >
            Edit
          </Button>
        }
      >
        <SettingsRow
          label={
            <a
              href={`https://github.com/${connection.repository}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex max-w-full items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/60"
            >
              <span className="break-all">{connection.repository}</span>
              <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </a>
          }
          description={accessLabel(connection.authMode)}
        >
          <Switch
            aria-label={`Receive deliveries from ${connection.repository}`}
            checked={connection.enabled}
            disabled={toggling}
            onCheckedChange={(enabled) => void toggle(enabled)}
          />
        </SettingsRow>
        {(error || !connection.enabled) && (
          <p
            role={error ? 'alert' : undefined}
            className={cn(
              'px-4 py-3 text-sm',
              error ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {error || 'Off: deliveries are recorded and ignored.'}
          </p>
        )}
        <LastDelivery delivery={connection.lastDelivery} onRefresh={actions.refresh} />
        {children?.(() => setSurface('token'))}
        <SettingsRow icon={Webhook} label="Webhook" description="Payload URL, secret and address">
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 shrink-0"
            aria-label={`Show webhook of ${connection.repository}`}
            onClick={() => setSurface('webhook')}
          >
            Show
          </Button>
        </SettingsRow>
        {footer}
      </SettingsSection>

      {(surface === 'edit' || surface === 'token') && (
        <EditRepository
          connection={connection}
          initialAuthMode={surface === 'token' ? 'token' : connection.authMode}
          shared={shared}
          onSave={actions.update}
          onClose={close}
        />
      )}
      {surface === 'webhook' && (
        <ManagementSurface open title={`Webhook of ${connection.repository}`} onClose={close} fit>
          <div className="flex flex-col gap-4 pb-1">
            <p className="text-muted-foreground text-sm">
              The values of the webhook on GitHub. Throw ignores events it does not use.
              {shared && ' Every project that follows this repository shares it.'}
            </p>
            <CopyField label="Payload URL" value={connection.webhookUrl} />
            <CopyField label="Content type" value={CONTENT_TYPE} />
            <div className="-mx-4 flex flex-col divide-y divide-foreground/[0.06]">
              <SettingsRow label="Secret" description="Shown once, when it was made">
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  onClick={() => setSurface('secret')}
                >
                  New secret
                </Button>
              </SettingsRow>
              <SettingsRow label="Address" description="Retires the URL above">
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  onClick={() => setSurface('url')}
                >
                  New URL
                </Button>
              </SettingsRow>
            </div>
            <div className="flex justify-end">
              <Button type="button" onClick={close}>
                Done
              </Button>
            </div>
          </div>
        </ManagementSurface>
      )}
      {surface === 'secret' && (
        <Confirm
          title="Make a new secret?"
          body={`GitHub’s deliveries from ${connection.repository} are refused until you paste the new secret into its webhook on GitHub.`}
          action="Make new secret"
          busyAction="Making…"
          onConfirm={async () => {
            await actions.rotateSecret();
            close();
          }}
          onClose={close}
        />
      )}
      {surface === 'url' && (
        <Confirm
          title="Move the webhook to a new URL?"
          body="The current URL stops answering at once. Paste the new one into the webhook on GitHub."
          action="Make new URL"
          busyAction="Making…"
          onConfirm={async () => {
            await actions.rotateUrl();
            haptics.success();
            setSurface('webhook');
          }}
          onClose={() => setSurface('webhook')}
        />
      )}
    </>
  );
}

/** A destructive or lasting change, confirmed in its own surface. */
export function Confirm({
  title,
  body,
  action,
  busyAction,
  destructive = false,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  action: string;
  busyAction: string;
  destructive?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <ManagementSurface open title={title} onClose={close} fit>
      <div className="flex flex-col gap-5 pb-1">
        <div className="text-muted-foreground text-sm">{body}</div>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await onConfirm();
              } catch {
                setError('Could not make the change. Try again.');
                setBusy(false);
              }
            }}
          >
            {busy ? busyAction : action}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

/** The last row of a repository's section: what takes it away from this page. */
export function RemoveRow({
  icon: Icon,
  label,
  onClick,
}: {
  icon: typeof FolderGit2;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-12 w-full items-center justify-center gap-2 p-3.5 font-medium text-destructive outline-none last:rounded-b-2xl focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset"
    >
      <Icon className="size-4" aria-hidden />
      {label}
    </button>
  );
}
