import { ArrowUp, ChevronsUpDown, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { useShell } from '@/components/AppShell/shell';
import { StagedFiles } from '@/components/TaskFiles/StagedFiles';
import { ScrollBox } from '@/components/ui/scroll-area';
import { useAttachmentsRefused } from '@/lib/compatibility';
import { checkSharedFiles, leaveOutSharedFile, waitingFiles } from '@/lib/incomingShares';
import { springs } from '@/lib/motion';
import { type ShareDraft, titleForFiles } from '@/lib/shareDraft';
import { hasArrived, type ListedFile } from '@/lib/stagedFiles';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { cn } from '@/lib/utils';
import {
  backlogOf,
  type Dismiss,
  focusPaletteInput,
  MAX_TITLE,
  type PaletteActions,
} from './actions';
import { ProjectBadge, ProjectOptions } from './ProjectOptions';

const noFiles: readonly ListedFile[] = [];

/** The files of the share that a window shows. It keeps them while it leaves. */
function useSharedFiles(share: ShareDraft | undefined) {
  const waiting = waitingFiles.use()[share?.id ?? ''];
  const last = useRef(noFiles);
  if (waiting) last.current = waiting;
  return last.current;
}

/**
 * Catch's quick note for a task: the title, where it lands and create. A project board
 * captures into its own backlog; on the cross-project board a project chip opens a
 * searchable list in place. So does it for what another app shared (ADR 0026), which also shows
 * the description and files it brings: nobody chose that task's board. The surface around it owns
 * its chrome, gestures, Back and focus on open.
 */
export function CaptureContent({
  actions,
  seed,
  share,
  dismiss,
  disabled,
  onClose,
}: {
  actions: PaletteActions;
  /** A title handed over from search, which opens on the project list when none is current. */
  seed: string;
  share?: ShareDraft;
  dismiss: Dismiss;
  disabled?: boolean;
  /** Shows a header with a close button, for the drawer; the desktop window has none. */
  onClose?: () => void;
}) {
  const shell = useShell();
  const reduced = useReducedMotion();
  const [title, setTitle] = useState(share?.title ?? seed);
  const [notes, setNotes] = useState(share?.notes ?? '');
  const board = share ? undefined : shell.project;
  const [projectId, setProjectId] = useState(() => {
    if (!share || shell.project) return shell.project?.id ?? '';
    // The project last opened, until another is chosen.
    const last = shell.workspace && shell.remembered.projects[shell.workspace.id];
    return (shell.projects.find((project) => project.id === last) ?? shell.projects[0])?.id ?? '';
  });
  const [choosing, setChoosing] = useState(!!seed && !shell.project);
  // The share itself is kept, but not what was changed in it.
  useEffect(() => (share ? holdUpdateReload() : undefined), [share]);
  const [error, setError] = useState('');
  const chosen = shell.projects.find((p) => p.id === projectId);
  const backlog = backlogOf(actions.statuses, chosen?.id);
  const shared = useSharedFiles(share);
  const takesFiles = !useAttachmentsRefused();
  const files = takesFiles ? shared : noFiles;
  const isWaiting = !files.every(hasArrived);
  const shareId = share?.id;
  const workspaceId = shell.workspace?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: again for each file that arrives
  useEffect(() => {
    if (shareId && workspaceId && takesFiles) checkSharedFiles(shareId, workspaceId);
  }, [shareId, workspaceId, takesFiles, shared]);
  // What a task of files alone is called if nothing is typed.
  const namedByFiles = titleForFiles(files.map(({ file }) => file));
  const trimmed = title.trim() || namedByFiles;
  const tooLong = trimmed.length > MAX_TITLE;
  const canCreate = trimmed.length > 0 && !tooLong && !!backlog && !isWaiting;
  const notice = tooLong
    ? 'Use 500 characters or fewer.'
    : chosen && !backlog
      ? actions.awaitingStatuses
        ? 'Loading statuses…'
        : 'Connect to load this project’s backlog before capturing.'
      : isWaiting
        ? 'Getting the files from the other app…'
        : shared.length > 0 && !takesFiles
          ? 'This server doesn’t take files. Only the title and text will be saved.'
          : '';

  function closePicker() {
    setChoosing(false);
    focusPaletteInput();
  }
  dismiss.current = () => {
    if (!choosing) return false;
    closePicker();
    return true;
  };

  function create() {
    if (!canCreate) {
      if (!chosen && trimmed) setChoosing(true);
      return;
    }
    const failure = share
      ? actions.create(chosen?.id, trimmed, {}, { share: { id: share.id, notes } })
      : actions.create(chosen?.id, title);
    setError(failure ?? '');
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {onClose && (
        <header className="flex shrink-0 items-center gap-2 py-2 pr-3 pl-5">
          <h2 className="min-w-0 flex-1 font-display font-semibold text-base">New task</h2>
          <motion.button
            type="button"
            aria-label="Close new task"
            onClick={onClose}
            whileTap={{ scale: 0.88 }}
            transition={springs.snappy}
            className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.06] outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            <X className="size-5" aria-hidden />
          </motion.button>
        </header>
      )}
      <ScrollBox className="shrink [--scrollbar-inset:0.5rem]">
        <textarea
          data-palette-input
          disabled={disabled}
          rows={1}
          aria-label="Task title"
          placeholder={namedByFiles || 'Task title'}
          autoComplete="off"
          autoCapitalize="sentences"
          enterKeyHint="done"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value.replace(/\n/g, ' '));
            setError('');
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== 'Enter') return;
            event.preventDefault();
            create();
          }}
          className="field-sizing-content block max-h-48 min-h-14 w-full resize-none bg-transparent px-5 pt-4 pb-3 font-display font-semibold text-lg leading-snug tracking-[-0.01em] outline-none placeholder:text-muted-foreground md:pt-5"
        />
        {share && (
          <textarea
            disabled={disabled}
            rows={1}
            aria-label="Description"
            placeholder="Describe the work…"
            autoCapitalize="sentences"
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            className="field-sizing-content block w-full resize-none bg-transparent px-5 pb-3 text-base leading-relaxed outline-none [overflow-wrap:anywhere] placeholder:text-muted-foreground md:text-sm"
          />
        )}
        {share && (
          <StagedFiles
            files={files}
            onLeaveOut={(id) => leaveOutSharedFile(share.id, id)}
            className="px-5 pb-3"
          />
        )}
      </ScrollBox>
      <AnimatePresence initial={false}>
        {choosing && (
          <motion.div
            key="projects"
            className="shrink-0 overflow-hidden"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={reduced ? { duration: 0 } : springs.smooth}
          >
            <div className="px-3 pb-2">
              <ProjectOptions
                label="Capture in"
                searchLabel="Find capture project"
                options={shell.projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                  keywords: project.key ?? '',
                  icon: <ProjectBadge color={project.color} icon={project.icon} />,
                }))}
                value={projectId}
                onChange={(value) => {
                  setProjectId(value);
                  setError('');
                  closePicker();
                }}
                onDismiss={closePicker}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {(notice || error) && (
        <p
          role={error || tooLong ? 'alert' : 'status'}
          className={cn(
            'px-5 pb-2 text-sm',
            error || tooLong ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {error || notice}
        </p>
      )}
      <footer className="flex shrink-0 items-center gap-1.5 px-3 pt-1 pb-3">
        {board ? (
          <span className="flex h-9 min-w-0 items-center gap-2 pl-1 text-sm">
            <ProjectBadge color={board.color} icon={board.icon} />
            <span className="min-w-0 truncate font-medium">{board.name}</span>
          </span>
        ) : (
          <motion.button
            type="button"
            aria-label="Choose capture project"
            aria-expanded={choosing}
            // Keeps the keyboard up, like Catch's quick-note tools.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => (choosing ? closePicker() : setChoosing(true))}
            whileTap={{ scale: 0.94 }}
            transition={springs.snappy}
            className="flex h-9 min-w-0 items-center gap-2 rounded-xl bg-foreground/[0.07] pr-2 pl-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            {chosen ? (
              <ProjectBadge color={chosen.color} icon={chosen.icon} />
            ) : (
              <span className="size-7 shrink-0" />
            )}
            <span className="min-w-0 truncate font-medium">{chosen?.name ?? 'Choose project'}</span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </motion.button>
        )}
        {backlog && (
          <span className="min-w-0 truncate px-1.5 text-muted-foreground text-xs">
            {backlog.name}
          </span>
        )}
        <span className="flex-1" />
        <motion.button
          type="button"
          aria-label="Create task"
          disabled={!trimmed}
          onPointerDown={(event) => event.preventDefault()}
          onClick={create}
          whileTap={{ scale: 0.88 }}
          transition={springs.snappy}
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-xl outline-none transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-ring/70',
            canCreate
              ? 'bg-brand text-brand-foreground shadow-[0_6px_16px_-6px_color-mix(in_oklab,var(--brand)_60%,transparent),inset_0_1px_0_rgb(255_255_255/0.45)]'
              : 'bg-foreground/[0.07] text-muted-foreground',
          )}
        >
          <ArrowUp className="size-5" strokeWidth={2.25} aria-hidden />
        </motion.button>
      </footer>
    </div>
  );
}
