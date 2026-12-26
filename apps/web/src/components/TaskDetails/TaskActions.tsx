import { isClosedCategory, type Status, type Task } from '@throw/shared';
import {
  Bell,
  BellRing,
  Check,
  Copy,
  CornerDownRight,
  CornerLeftUp,
  GitPullRequest,
  Link2,
  RotateCcw,
} from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { ariaShortcut, ShortcutKeys } from '@/components/KeyboardShortcuts/Keys';
import { Button } from '@/components/ui/button';
import { useBackHandler } from '@/lib/backButton';
import { feelStatusChange, haptics } from '@/lib/haptics';
import { getServerUrl } from '@/lib/serverUrl';
import { promoteSubtask, sendTask } from '@/lib/tasks';

// The rows of the dock's other panels, as Catch's move picker draws them.
const action =
  'h-12 justify-start gap-2.5 rounded-[calc(var(--dock-radius)-0.25rem)] bg-foreground/[0.04] px-4 text-foreground/80 hover:bg-foreground/[0.07] hover:text-foreground [&_svg]:size-4';

/**
 * Set a reminder, link another task or GitHub, move it under another task or out of its parent, close or
 * reopen it, and copy its link. Content only: whatever hosts it closes it from `onDone` and
 * returns focus to what opened it.
 */
export function TaskActions({
  task,
  statuses,
  onDone,
  reminder = null,
  onReminder,
  onLink,
  onLinkGithub,
  onMoveUnder,
}: {
  task: Task;
  statuses: Status[];
  onDone(): void;
  /** The signed-in user's reminder still to ring (ADR 0021), as it reads. */
  reminder?: string | null;
  /** Given where the server keeps reminders. */
  onReminder?: () => void;
  onLink?: () => void;
  /** Given while the project has anything on GitHub to link to. */
  onLinkGithub?: () => void;
  /** Given while some task of its project can take it as a subtask. */
  onMoveUnder?: () => void;
}) {
  const [link, setLink] = useState<string | null>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  useBackHandler(link !== null, () => setLink(null));
  const status = statuses.find((row) => row.id === task.statusId);
  const closed = status && isClosedCategory(status.category);
  const target = statuses.find(
    (row) => row.category === (closed ? 'backlog' : 'done') && row.isDefault,
  );
  return (
    <>
      <div className="flex flex-col gap-1.5 px-2 pt-2 pb-1">
        {onReminder && (
          <Button variant="ghost" className={action} onClick={onReminder}>
            {reminder ? <BellRing className="text-primary" /> : <Bell />}
            <span className="min-w-0 truncate">{reminder ?? 'Set a reminder'}</span>
          </Button>
        )}
        {onLink && (
          <Button
            variant="ghost"
            className={action}
            aria-keyshortcuts={ariaShortcut('taskLink')}
            onClick={onLink}
          >
            <Link2 />
            Link a task
            <ShortcutKeys
              id="taskLink"
              spoken={false}
              className="ml-auto hidden pointer-fine:inline-flex"
            />
          </Button>
        )}
        {onLinkGithub && (
          <Button variant="ghost" className={action} onClick={onLinkGithub}>
            <GitPullRequest />
            Link to GitHub
          </Button>
        )}
        {task.parentId !== null && (
          <Button
            variant="ghost"
            className={action}
            onClick={() => {
              try {
                promoteSubtask(task.id);
                haptics.success();
              } catch {
                toast.error('The subtask could not be promoted. Try again.');
              }
              onDone();
            }}
          >
            <CornerLeftUp />
            Promote to task
          </Button>
        )}
        {onMoveUnder && (
          <Button variant="ghost" className={action} onClick={onMoveUnder}>
            <CornerDownRight />
            {task.parentId === null ? 'Make subtask of…' : 'Move to another parent…'}
          </Button>
        )}
        {target && (
          <Button
            variant="ghost"
            className={action}
            onClick={() => {
              sendTask(task.id, target.id);
              feelStatusChange(target.category);
              onDone();
            }}
          >
            {closed ? <RotateCcw /> : <Check />}
            {closed ? 'Reopen task' : 'Close task'}
          </Button>
        )}
        <Button
          variant="ghost"
          className={action}
          onClick={() => {
            const href = new URL(
              `/w/${task.workspaceId}/p/${task.projectId}?view=board&task=${task.id}`,
              getServerUrl(),
            ).href;
            if (!navigator.clipboard) setLink(href);
            else
              void navigator.clipboard.writeText(href).then(
                () => {
                  toast.success('Task link copied');
                  onDone();
                },
                () => setLink(href),
              );
          }}
        >
          <Copy />
          Copy task link
        </Button>
      </div>
      <Dialog.Root
        open={link !== null}
        onOpenChange={(open) => {
          if (!open) setLink(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content
            className="glass-thick fixed top-1/2 left-1/2 z-[60] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-3xl p-6 outline-none"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              linkRef.current?.focus();
              linkRef.current?.select();
            }}
            // Once the dialog has let go of focus, the host can return it to its opener.
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              onDone();
            }}
          >
            <Dialog.Title className="font-display font-semibold text-xl">Task link</Dialog.Title>
            <Dialog.Description className="mt-2 text-muted-foreground text-sm">
              Select and copy this link.
            </Dialog.Description>
            <input
              ref={linkRef}
              aria-label="Task link"
              readOnly
              value={link ?? ''}
              onFocus={(event) => event.currentTarget.select()}
              className="mt-4 h-11 w-full rounded-xl bg-background px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60"
            />
            <Dialog.Close asChild>
              <Button className="mt-4">Done</Button>
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
