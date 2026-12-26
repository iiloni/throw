import {
  AudioLines,
  CloudUpload,
  Download,
  Ellipsis,
  File as FileIcon,
  Image as ImageIcon,
  Maximize2,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  Video,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint/Hint';
import { IconButton } from '@/components/IconButton/IconButton';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { addedFile } from '@/lib/attachFiles';
import {
  removeAttachmentWithUndo,
  retryAttachment,
  type TaskAttachment,
  useAttachmentSource,
} from '@/lib/attachments';
import { formatSize } from '@/lib/fileSize';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { canOpen } from '../MediaViewer/viewer';
import { AttachButton } from './AttachButton';
import { formatDuration, isTile, isViewable, splitName, uploadText, waitingText } from './fileText';
import { canSave, openAttachment, saveAttachment } from './openAttachment';
import { openRenameFile } from './RenameFile';

/** How many show before “Show all”: two or three rows of pictures, and a few cards. */
const TILES = 6;
const CARDS = 4;

const kindIcon = { image: ImageIcon, video: Video, audio: AudioLines, file: FileIcon };
const kindName = { image: 'image', video: 'video', audio: 'audio', file: 'file' };

/** The file's picture, or `children` while there is none that this browser can draw. */
function Picture({ file, children }: { file: TaskAttachment; children: ReactNode }) {
  const { url, state, retry } = useAttachmentSource(file, 'preview');
  const [broken, setBroken] = useState<string | null>(null);
  const hasRetried = useRef(false);
  if (url && broken !== url)
    return (
      <img
        src={url}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => {
          // A link may have expired since. A second failure is the file's own.
          if (url.startsWith('blob:') || hasRetried.current) return setBroken(url);
          hasRetried.current = true;
          retry();
        }}
        className="size-full object-cover"
      />
    );
  if (state === 'loading')
    return (
      <span
        aria-hidden
        className="size-full animate-pulse bg-foreground/[0.06] motion-reduce:animate-none"
      />
    );
  return children;
}

function FileName({ name, className }: { name: string; className?: string }) {
  const [head, tail] = splitName(name);
  return (
    <Hint label={name} whenTruncated>
      <span className={cn('flex min-w-0 whitespace-pre', className)}>
        <span className="truncate">{head}</span>
        {tail && <span className="shrink-0">{tail}</span>}
      </span>
    </Hint>
  );
}

const RADIUS = 8;
const ROUND = 2 * Math.PI * RADIUS;

/** How far an upload has got: a ring that fills, or a cloud while it waits. */
function UploadMark({ file, className }: { file: TaskAttachment; className?: string }) {
  const { upload, status } = file;
  if (upload?.state === 'uploading')
    return (
      <span
        role="progressbar"
        aria-label={`Uploading ${file.name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(upload.progress * 100)}
        className={className}
      >
        <svg
          viewBox="0 0 20 20"
          aria-hidden="true"
          className={cn(
            'size-5 -rotate-90',
            upload.progress >= 1 && 'animate-pulse motion-reduce:animate-none',
          )}
        >
          <circle
            cx="10"
            cy="10"
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            opacity="0.3"
          />
          <circle
            cx="10"
            cy="10"
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={ROUND}
            strokeDashoffset={ROUND * (1 - Math.max(0.04, upload.progress))}
          />
        </svg>
      </span>
    );
  if (upload?.state === 'waiting' || (!upload && status === 'pending'))
    return (
      <span className={className}>
        <CloudUpload aria-hidden className="size-4" />
      </span>
    );
  return null;
}

type Listed = {
  file: TaskAttachment;
  files: readonly TaskAttachment[];
  /** Whether the reader may rename and remove it. */
  canChange: boolean;
};

const open = (file: TaskAttachment, files: readonly TaskAttachment[]) => {
  haptics.selection();
  openAttachment(file, files);
};

/** Whether a tap on a file does something yet: it opens, or it is saved. */
const isReadable = (file: TaskAttachment) => (isViewable(file) ? canOpen(file) : canSave(file));

/** Focus goes to the next file, as the one that had it is leaving. */
function focusNeighbour(from: HTMLElement | null) {
  const item = from?.closest('[data-file]');
  const all = [
    ...(item?.closest('[data-files]')?.querySelectorAll<HTMLElement>('[data-file]') ?? []),
  ];
  const at = item instanceof HTMLElement ? all.indexOf(item) : -1;
  (all[at + 1] ?? all[at - 1])
    ?.querySelector<HTMLElement>('button')
    ?.focus({ preventScroll: true });
}

function FileMenu({ file, files, canChange, className }: Listed & { className?: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  // Rename and Remove send focus elsewhere than back to the button.
  const keepsFocus = useRef(false);
  const opens = isViewable(file) && canOpen(file);
  const saves = canSave(file);
  if (!opens && !saves && !canChange) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton
          ref={trigger}
          label={`Manage ${file.name}`}
          tooltip={false}
          className={cn('relative after:absolute after:-inset-1.5', className)}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      {/* Above the task pane and the phone's drawer. */}
      <DropdownMenuContent
        align="end"
        className="z-[80] pointer-coarse:[&_[role=menuitem]]:min-h-11"
        data-no-swipe=""
        onCloseAutoFocus={(event) => {
          if (keepsFocus.current) event.preventDefault();
          keepsFocus.current = false;
        }}
      >
        {opens && (
          <DropdownMenuItem onSelect={() => open(file, files)}>
            <Maximize2 /> Open
          </DropdownMenuItem>
        )}
        {saves && (
          <DropdownMenuItem onSelect={() => void saveAttachment(file)}>
            <Download /> Save to device
          </DropdownMenuItem>
        )}
        {canChange && (
          <>
            <DropdownMenuItem
              onSelect={() => {
                keepsFocus.current = true;
                openRenameFile(file, trigger.current);
              }}
            >
              <Pencil /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => {
                keepsFocus.current = true;
                remove(file, trigger.current);
              }}
            >
              <Trash2 /> Remove
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function remove(file: TaskAttachment, from: HTMLElement | null) {
  try {
    focusNeighbour(from);
    removeAttachmentWithUndo(file);
    haptics.warning();
  } catch {
    toast.error('The file could not be removed. Try again.');
  }
}

/** One file's place in a list. It arrives and leaves in place, and is lit when just added. */
function FileItem({
  file,
  className,
  children,
}: {
  file: TaskAttachment;
  className?: string;
  children: ReactNode;
}) {
  const isPresent = useIsPresent();
  const reduced = useReducedMotion();
  const item = useRef<HTMLLIElement>(null);
  const added = addedFile.use() === file.id;
  useEffect(() => {
    const element = item.current;
    // The other copy of the list, folded away, leaves it to the one that shows.
    if (!added || !element || element.closest('[inert]')) return;
    addedFile.set(null);
    element.scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
  }, [added, reduced]);
  return (
    <motion.li
      ref={item}
      data-file={file.id}
      inert={!isPresent}
      initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
      transition={reduced ? curves.fade : { ...springs.snappy, opacity: curves.fade }}
      className={cn('group/file relative min-w-0 scroll-m-4', className)}
    >
      {children}
    </motion.li>
  );
}

const mark =
  'pointer-events-none absolute flex h-6 items-center justify-center rounded-full bg-black/60 text-white';

/** An image or a video: its picture, with a badge for what the picture cannot say. */
function Tile(props: Listed) {
  const { file, files } = props;
  const Icon = kindIcon[file.kind];
  const readable = isReadable(file);
  const state = uploadText(file);
  const duration = file.durationMs === null ? null : formatDuration(file.durationMs);
  return (
    <FileItem file={file} className="aspect-square">
      <Hint label={`${file.name} · ${state ?? formatSize(file.size)}`}>
        <button
          type="button"
          // It keeps its place and its name for a reader when there is nothing to open yet.
          aria-disabled={!readable || undefined}
          aria-label={[
            readable ? `${isViewable(file) ? 'Open' : 'Save'} ${file.name}` : file.name,
            kindName[file.kind],
            file.kind === 'video' ? duration : null,
            file.upload?.state === 'uploading' ? 'uploading' : state,
          ]
            .filter(Boolean)
            .join(', ')}
          onClick={() => readable && open(file, files)}
          className="flex size-full items-center justify-center overflow-hidden rounded-xl bg-foreground/[0.05] outline-none transition-[filter] duration-200 after:pointer-events-none after:absolute after:inset-0 after:rounded-xl after:ring-1 after:ring-foreground/[0.09] after:ring-inset hover:brightness-95 focus-visible:ring-[3px] focus-visible:ring-ring/60 aria-disabled:cursor-default"
        >
          <Picture file={file}>
            <span className="flex w-full min-w-0 flex-col items-center gap-1.5 px-2 text-muted-foreground">
              <Icon aria-hidden className="size-6 shrink-0" />
              <span aria-hidden className="flex w-full justify-center text-[0.6875rem]">
                <FileName name={file.name} />
              </span>
            </span>
          </Picture>
        </button>
      </Hint>
      {file.kind === 'video' && (
        <span
          aria-hidden
          className={cn(mark, 'right-1.5 bottom-1.5 gap-1 px-1.5 text-[0.6875rem] tabular-nums')}
        >
          <Play className="size-3 fill-current" />
          {duration}
        </span>
      )}
      <UploadMark file={file} className={cn(mark, 'bottom-1.5 left-1.5 size-6')} />
      <FileMenu
        {...props}
        // A mouse finds it on the picture it points at. A finger always sees it.
        className="absolute! top-1 right-1 size-7 bg-black/55 text-white transition-opacity duration-150 hover:bg-black/70 hover:text-white focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:size-8 pointer-fine:opacity-0 pointer-fine:group-hover/file:opacity-100 pointer-fine:group-focus-within/file:opacity-100 [&_svg]:size-4"
      />
    </FileItem>
  );
}

/** A file with nothing to see, or one that failed: its name, and how it stands. */
function FileCard(props: Listed) {
  const { file, files, canChange } = props;
  const Icon = kindIcon[file.kind];
  const readable = isReadable(file);
  const failed = file.upload?.state === 'failed';
  const state = uploadText(file);
  return (
    <FileItem
      file={file}
      className="flex items-center gap-2.5 rounded-2xl bg-foreground/[0.04] p-2 pr-1 ring-1 ring-foreground/[0.07] ring-inset"
    >
      <span
        aria-hidden
        className={cn(
          'flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-foreground/[0.06] text-muted-foreground',
          failed && 'self-start',
        )}
      >
        {file.kind === 'image' || file.kind === 'video' ? (
          <Picture file={file}>
            <Icon className="size-5" />
          </Picture>
        ) : (
          <Icon className="size-5" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        {readable ? (
          <button
            type="button"
            aria-label={`${isViewable(file) ? 'Open' : 'Save'} ${file.name}`}
            onClick={() => open(file, files)}
            // The whole card acts, except for its own buttons, which lie above.
            className="flex max-w-full text-left font-medium text-sm outline-none after:absolute after:inset-0 after:rounded-2xl after:transition-colors hover:after:bg-foreground/[0.03] focus-visible:after:ring-[3px] focus-visible:after:ring-ring/60"
          >
            <FileName name={file.name} />
          </button>
        ) : (
          <FileName name={file.name} className="font-medium text-sm" />
        )}
        <p
          className={cn(
            'text-xs tabular-nums',
            failed ? 'text-destructive [overflow-wrap:anywhere]' : 'truncate text-muted-foreground',
          )}
        >
          {failed ? state : [formatSize(file.size), state].filter(Boolean).join(' · ')}
        </p>
        {failed && canChange && (
          <div className="relative mt-1 -ml-2 flex flex-wrap">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 rounded-full px-2.5 pointer-coarse:h-10 [&_svg]:size-3.5"
              onClick={() => {
                haptics.selection();
                retryAttachment(file.id).catch(() =>
                  toast.error('The file could not be tried again.'),
                );
              }}
            >
              <RotateCcw /> Try again
            </Button>
          </div>
        )}
      </div>
      <UploadMark file={file} className="shrink-0 text-muted-foreground" />
      <FileMenu
        {...props}
        className={cn(
          'size-9 shrink-0 text-muted-foreground pointer-coarse:size-10 [&_svg]:size-4',
          failed && 'self-start',
        )}
      />
    </FileItem>
  );
}

/**
 * Files of one task or comment, in the order they were attached: pictures in a grid that fits the
 * width it has, then cards. A long list starts folded.
 */
export function FileList({
  files,
  canChange,
  label,
}: {
  files: readonly TaskAttachment[];
  canChange: boolean;
  label: string;
}) {
  const [isUnfolded, setUnfolded] = useState(false);
  const tiles = files.filter(isTile);
  const cards = files.filter((file) => !isTile(file));
  // One that stopped is never folded away: it needs the user.
  const failed = cards.filter(({ upload }) => upload?.state === 'failed').length;
  const cardLimit = Math.max(CARDS, failed);
  const folds = tiles.length > TILES || cards.length > cardLimit;
  const byNeed = [...cards].sort(
    (a, b) => Number(b.upload?.state === 'failed') - Number(a.upload?.state === 'failed'),
  );
  const shownTiles = isUnfolded ? tiles : tiles.slice(0, TILES);
  const shownCards = isUnfolded ? byNeed : byNeed.slice(0, cardLimit);
  const added = addedFile.use();
  const isHidden =
    added !== null &&
    files.some(({ id }) => id === added) &&
    ![...shownTiles, ...shownCards].some(({ id }) => id === added);
  if (isHidden && !isUnfolded) setUnfolded(true);
  const waiting = waitingText(files);
  const item = (file: TaskAttachment) => ({ file, files, canChange });
  return (
    <div data-files="" className="flex flex-col gap-2">
      <ul
        aria-label={`${label}: images and videos`}
        // At least two beside each other in the side column, and more where there is room.
        className="grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2 empty:hidden"
      >
        <AnimatePresence initial={false}>
          {shownTiles.map((file) => (
            <Tile key={file.id} {...item(file)} />
          ))}
        </AnimatePresence>
      </ul>
      <ul aria-label={label} className="flex flex-col gap-2 empty:hidden">
        <AnimatePresence initial={false}>
          {shownCards.map((file) => (
            <FileCard key={file.id} {...item(file)} />
          ))}
        </AnimatePresence>
      </ul>
      {folds && (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={isUnfolded}
          className="self-start rounded-full text-muted-foreground pointer-coarse:h-10"
          onClick={() => {
            haptics.toggle();
            setUnfolded(!isUnfolded);
          }}
        >
          {isUnfolded ? 'Show fewer' : `Show all ${files.length} files`}
        </Button>
      )}
      {/* Always there, out of the way while empty, so that a screen reader hears it change. */}
      <p role="status" className="px-1 text-muted-foreground text-xs empty:absolute">
        {waiting}
      </p>
    </div>
  );
}

/** A task's own files under their heading, in the side column or below the description. */
export function TaskFiles({
  files,
  onAttach,
  onNear,
}: {
  files: readonly TaskAttachment[];
  /** Adds picked files, or absent while the server takes none. */
  onAttach?: (files: File[]) => void;
  /** The user is about to pick. */
  onNear?: () => void;
}) {
  return (
    <section aria-label="Files" className="flex flex-col gap-2">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h2 className="px-1 font-medium text-muted-foreground text-xs tabular-nums">
          Files · {files.length}
        </h2>
        {onAttach && (
          <AttachButton label="Add files" icon="plus" onNear={onNear} onPick={onAttach} />
        )}
      </div>
      <FileList files={files} canChange label="Files" />
    </section>
  );
}

/**
 * Room for the files section, in the task or its column: it opens as the first file comes and folds
 * after the last one goes. Files that were there when the task opened are simply there.
 */
export function FilesRoom({
  open: isOpen,
  loading,
  placement,
  children,
}: {
  open: boolean;
  loading: boolean;
  placement: 'inline' | 'column';
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const [settled, setSettled] = useState(!loading);
  const [isMoving, setMoving] = useState(false);
  useEffect(() => {
    if (!loading) setSettled(true);
  }, [loading]);
  return (
    <AnimatePresence initial={false}>
      {isOpen && (
        <motion.div
          initial={settled ? (reduced ? { opacity: 0 } : { height: 0, opacity: 0 }) : false}
          animate={{ height: 'auto', opacity: 1 }}
          exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={reduced ? curves.fade : { height: springs.pane, opacity: curves.fade }}
          onAnimationStart={() => setMoving(true)}
          onAnimationComplete={() => setMoving(false)}
          // Clipped only while it moves, so that focus rings show at rest.
          style={{ overflow: isMoving ? 'clip' : undefined }}
          // The space above it opens with it, which in the column is the gap of its flex list.
          className={cn(placement === 'column' && 'group/room not-first:-mt-6')}
        >
          <div className={placement === 'inline' ? 'pt-8' : 'group-not-first/room:pt-6'}>
            {children}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
