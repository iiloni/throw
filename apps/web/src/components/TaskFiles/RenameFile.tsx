import { type Attachment, MAX_ATTACHMENT_NAME_LENGTH } from '@throw/shared';
import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { openTaskPanel } from '@/components/TaskDetails/TaskControls';
import { Button } from '@/components/ui/button';
import { renameAttachment } from '@/lib/attachments';
import { haptics } from '@/lib/haptics';
import { createStore } from '@/lib/store';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';

const renaming = createStore<Pick<Attachment, 'id' | 'name'> | null>(null);

/** Opens the rename panel in the dock of the file's task. Closing it returns focus to `trigger`. */
export function openRenameFile(
  { id, name, taskId }: Pick<Attachment, 'id' | 'name' | 'taskId'>,
  trigger: HTMLElement | null,
) {
  renaming.set({ id, name });
  openTaskPanel(taskId, 'rename-file', trigger);
}

/** Renames the file it was opened for. */
export function RenameFilePanel({ onDone, onClose }: { onDone: () => void; onClose?: () => void }) {
  const file = renaming.use();
  return file && <RenameForm key={file.id} file={file} onDone={onDone} onClose={onClose} />;
}

function RenameForm({
  file,
  onDone,
  onClose,
}: {
  file: Pick<Attachment, 'id' | 'name'>;
  onDone: () => void;
  onClose?: () => void;
}) {
  const [name, setName] = useState(file.name);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const isChanged = name !== file.name;
  useEffect(() => (isChanged ? holdUpdateReload() : undefined), [isChanged]);
  useEffect(() => {
    // After the menu it came from has let go of focus. The extension is seldom what changes.
    const frame = requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      const dot = file.name.lastIndexOf('.');
      input.current?.setSelectionRange(0, dot > 0 ? dot : file.name.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [file.name]);
  return (
    <form
      className="flex flex-col gap-2.5 px-3 pt-2 pb-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!name.trim()) return;
        try {
          await renameAttachment(file.id, name);
          haptics.success();
          onDone();
        } catch {
          setError('The file could not be renamed. It may have been removed.');
        }
      }}
    >
      {/* The phone's drawer has a title and a cross of its own. */}
      <div className={onClose ? 'flex min-h-8 items-center justify-between gap-2' : 'sr-only'}>
        <label
          htmlFor={id}
          className="px-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]"
        >
          File name
        </label>
        {onClose && (
          <IconButton
            label="Close"
            tooltip={false}
            className="-mr-1 size-8 text-muted-foreground [&_svg]:size-4"
            onClick={onClose}
          >
            <X />
          </IconButton>
        )}
      </div>
      <div className="flex items-center gap-2">
        <input
          ref={input}
          id={id}
          value={name}
          maxLength={MAX_ATTACHMENT_NAME_LENGTH}
          autoComplete="off"
          enterKeyHint="done"
          onChange={(event) => {
            setName(event.target.value);
            setError(null);
          }}
          className="h-11 min-w-0 flex-1 rounded-xl border border-border bg-background/40 px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset md:text-sm"
        />
        <Button type="submit" disabled={!name.trim()} className="h-11 rounded-xl">
          Rename
        </Button>
      </div>
      {error && (
        <p role="alert" className="px-1 text-destructive text-sm">
          {error}
        </p>
      )}
    </form>
  );
}
