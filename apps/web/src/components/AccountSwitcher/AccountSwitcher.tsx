import { type ReactNode, useState } from 'react';
import { accountLabel } from '@/components/AccountAvatar/AccountAvatar';
import { Hint } from '@/components/Hint/Hint';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useBackHandler } from '@/lib/backButton';
import { cn } from '@/lib/utils';
import { AccountList } from './AccountList';
import { AccountSwipeButton } from './AccountSwipeButton';
import { useDeviceAccounts } from './deviceAccounts';

/**
 * The account in use at the foot of the desktop rail (ADR 0016). A swipe across its avatar
 * changes to the next or previous account; a click opens the list of them beside the rail. On a
 * short rail its menu also holds Settings, which folds out of the rail, and its avatar the dot of a
 * waiting update.
 */
export function AccountSwitcher({
  expanded,
  active = false,
  marks,
  description,
  menu,
}: {
  expanded: boolean;
  /** The page on screen is one that `menu` leads to. */
  active?: boolean;
  /** Laid over the avatar, and only drawn: `description` says what they mean. */
  marks?: ReactNode;
  description?: string;
  /** Rows under the accounts, given what closes the menu. */
  menu?: (close: () => void) => ReactNode;
}) {
  const { accounts, current } = useDeviceAccounts();
  const [open, setOpen] = useState(false);
  useBackHandler(open, () => setOpen(false));
  if (!current) return null;
  const label = accountLabel(current);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label={label} side="right" disabled={expanded || open}>
        <PopoverTrigger asChild>
          <AccountSwipeButton
            accounts={accounts}
            {...(description && {
              'aria-description': [
                description,
                accounts.length > 1 ? 'Swipe to switch accounts' : null,
              ]
                .filter(Boolean)
                .join('. '),
            })}
            current={current}
            // Centred where the rail's icons are.
            avatarClassName="mx-1"
            className={cn(
              'relative flex h-11 w-full shrink-0 items-center gap-3 rounded-2xl px-2 text-left text-muted-foreground text-sm outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring',
              active && 'bg-accent font-semibold text-foreground',
              open && !active && 'bg-accent/60',
            )}
          >
            {/* Laid out for the open rail and faded with its width, as the rail's rows are. */}
            <span aria-hidden className="flex min-w-0 flex-1 overflow-hidden">
              <span className="rail-span rail-label truncate whitespace-nowrap">{label}</span>
            </span>
            {marks && (
              <span aria-hidden className="pointer-events-none absolute top-1.5 left-3 size-8">
                {marks}
              </span>
            )}
          </AccountSwipeButton>
        </PopoverTrigger>
      </Hint>
      <PopoverContent
        side="right"
        align="end"
        sideOffset={12}
        className="max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto p-2"
        collisionPadding={12}
        aria-label="Account"
      >
        <AccountList onLeave={() => setOpen(false)} />
        {menu && (
          <div className="mt-2 flex flex-col gap-0.5 border-t pt-2">
            {menu(() => setOpen(false))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
