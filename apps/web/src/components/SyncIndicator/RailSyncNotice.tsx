import {
  CircleArrowUp,
  CloudAlert,
  CloudOff,
  CloudUpload,
  LogIn,
  type LucideIcon,
  Server,
} from 'lucide-react';
import { useId, useState } from 'react';
import { Hint } from '@/components/Hint/Hint';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useBackHandler } from '@/lib/backButton';
import { useSyncStatus } from '@/lib/syncStatus';
import {
  BlockedQuestion,
  NOTICE_POPOVER,
  type SyncNotice,
  syncNotice,
  useSignInAgain,
} from './SyncIndicator';

const ICONS: Record<SyncNotice['kind'], LucideIcon> = {
  'signed-out': LogIn,
  'client-too-old': CircleArrowUp,
  'server-too-old': Server,
  offline: CloudOff,
  blocked: CloudAlert,
  saving: CloudUpload,
};

const KEPT = 'Your changes are kept on this device and sent';

/**
 * The sync notice as a row of the rail, where a pill has no room for its words. Like the rail's
 * other rows it is laid out for the open rail and clipped, so it keeps its height and place as the
 * rail opens and shuts, and its icon stands on the icon column. A press says what it is about, which
 * is how touch reads the shut rail's; "Sign in again" is the open row's own action, and is in the
 * popover for the shut one.
 */
export function RailSyncNotice({ expanded }: { expanded: boolean }) {
  const status = useSyncStatus();
  const { leaving, error, signInAgain } = useSignInAgain();
  const [open, setOpen] = useState(false);
  const textId = useId();
  const notice = syncNotice(status);
  const shown = open && notice !== null;
  useBackHandler(shown, () => setOpen(false));
  if (!notice) {
    // Not kept for the next notice, which nobody has asked about.
    if (open) setOpen(false);
    return null;
  }
  const { kind, text } = notice;
  const Icon = ICONS[kind];
  const action = kind === 'signed-out' ? 'Sign in again' : kind === 'blocked' ? 'Details' : null;
  const name = kind === 'blocked' ? 'Blocked change' : text;
  return (
    <div data-rail-notice={kind}>
      <span id={textId} role="status" className="sr-only">
        {text}
      </span>
      <Popover open={shown} onOpenChange={setOpen}>
        <Hint label={text} side="right" disabled={expanded || shown}>
          <PopoverTrigger
            aria-label={expanded && action ? action : name}
            aria-describedby={textId}
            disabled={expanded && leaving}
            onClick={(event) => {
              if (!expanded || kind !== 'signed-out' || shown) return;
              // Straight to the sign-in page; the popover opens only to say why that has to wait.
              event.preventDefault();
              void signInAgain().then((left) => {
                if (!left) setOpen(true);
              });
            }}
            className="flex h-11 w-full items-center rounded-2xl bg-secondary px-2 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
          >
            <span aria-hidden className="flex min-w-0 flex-1 overflow-hidden">
              <span className="rail-span flex items-center gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center">
                  <Icon className="size-5" />
                </span>
                <span className="rail-label min-w-0 flex-1 leading-4">
                  <span className={action ? 'block truncate' : 'line-clamp-2'}>{text}</span>
                  {action && <span className="block font-medium text-brand-link">{action}</span>}
                </span>
              </span>
            </span>
          </PopoverTrigger>
        </Hint>
        <PopoverContent
          side="right"
          align="end"
          sideOffset={12}
          collisionPadding={12}
          aria-label={name}
          className={NOTICE_POPOVER}
        >
          {kind === 'blocked' && status.blocked ? (
            <BlockedQuestion key={status.blocked.id} change={status.blocked} />
          ) : (
            <>
              <p className="font-semibold">{text}</p>
              <p className="text-muted-foreground">{explain(kind, status.sharedTab)}</p>
              {kind === 'signed-out' && (
                <>
                  {error && <p role="alert">{error}</p>}
                  <Button
                    className="mt-1 min-h-11 self-end"
                    disabled={leaving}
                    onClick={() => void signInAgain()}
                  >
                    Sign in again
                  </Button>
                </>
              )}
            </>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function explain(kind: SyncNotice['kind'], sharedTab: boolean) {
  switch (kind) {
    case 'signed-out':
      return `Your session has ended. ${KEPT} once you sign in again.`;
    case 'client-too-old':
      return `Your server needs a newer version of this app. ${KEPT} once the app is updated.`;
    case 'server-too-old':
      return `This app needs a newer version of your server. ${KEPT} once the server is updated.`;
    case 'offline':
      return sharedTab
        ? 'Another tab keeps the changes you make offline. This one needs a connection to save any.'
        : `The server can’t be reached. ${KEPT} once it can.`;
    default:
      return 'Your latest changes are on their way to the server.';
  }
}
