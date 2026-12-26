import { Capacitor } from '@capacitor/core';
import { useRouterState } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, Download, X, ZoomIn, ZoomOut } from 'lucide-react';
import {
  AnimatePresence,
  animate,
  motion,
  useIsPresent,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import { Dialog } from 'radix-ui';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import { IconButton } from '@/components/IconButton/IconButton';
import { type TaskAttachment, useTaskAttachments } from '@/lib/attachments';
import { useBackHandler } from '@/lib/backButton';
import { formatSize } from '@/lib/fileSize';
import { useDesktop } from '@/lib/media';
import { curves, springs } from '@/lib/motion';
import { useDarkSystemBars } from '@/lib/systemBars';
import { cn } from '@/lib/utils';
import { formatDuration, splitName } from '../TaskFiles/fileText';
import { canSave, saveAttachment } from '../TaskFiles/openAttachment';
import { PhotoSlide, PlayerSlide } from './Slides';
import type { Size } from './transform';
import type { PhotoZoom } from './usePhotoZoom';
import { useStageGestures } from './useStageGestures';
import { type OpenedFile, openedFile, viewableFiles } from './viewer';

const inApp = Capacitor.isNativePlatform();
/** Between two files as they pass. */
const GAP = 16;
/** What the bars take above and below a photo, where there is height to spare for them. */
const BARS = 168;
const BARS_FIT_FROM = 640;
const STEP = 1.5;

/** Shows the file that was opened, above everything. The app has one, beside its pages. */
export function MediaViewerHost() {
  const opened = openedFile.use();
  // A page or a task that opens or closes underneath, as by the browser's Back, takes it along.
  const place = useRouterState({
    select: ({ location }) =>
      `${location.pathname} ${(location.search as { task?: unknown }).task ?? ''}`,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes as the place changes.
  useEffect(() => () => openedFile.set(null), [place]);
  return (
    <AnimatePresence>
      {opened && <OpenedViewer key={opened.file.id} opened={opened} />}
    </AnimatePresence>
  );
}

/** Follows the list as it changes, also by other people. */
function OpenedViewer({ opened }: { opened: OpenedFile }) {
  const { taskId, commentId } = opened.file;
  const { attachments, isLoading } = useTaskAttachments(taskId);
  const files = useMemo(
    () =>
      viewableFiles(
        isLoading ? opened.files : attachments.filter((file) => file.commentId === commentId),
      ),
    [attachments, isLoading, commentId, opened],
  );
  return <MediaViewer opened={opened.file} files={files} onClose={() => openedFile.set(null)} />;
}

/** The thumbnail or card of a file that can be reached, as the task may have two copies of a list. */
const buttonOf = (id: string) =>
  [...document.querySelectorAll<HTMLElement>(`[data-file="${CSS.escape(id)}"]`)]
    .find((item) => !item.closest('[inert]'))
    ?.querySelector<HTMLElement>('button');

export function MediaViewer({
  opened,
  files,
  onClose,
}: {
  opened: TaskAttachment;
  /** The files to page between, as they are now. */
  files: readonly TaskAttachment[];
  onClose: () => void;
}) {
  const isPresent = useIsPresent();
  const reduced = useReducedMotion();
  const desktop = useDesktop();
  const content = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  // Each file has a slot on a long track, which moves under the stage. `slot` is the current one's.
  const [{ id, slot }, setPlace] = useState({ id: opened.id, slot: 0 });
  const [zoom, setZoom] = useState<PhotoZoom | null>(null);
  const [isBare, setBare] = useState(false);
  const hasPaged = useRef(false);
  const trackX = useMotionValue(0);
  const dragY = useMotionValue(0);

  const index = files.findIndex((file) => file.id === id);
  const last = useRef({ file: opened, index: Math.max(0, index) });
  useLayoutEffect(() => {
    const file = files[index];
    if (file) last.current = { file, index };
  });
  const file = files[index] ?? last.current.file;

  // Someone removed it, or another tab did: the next one takes its place.
  useEffect(() => {
    if (!isPresent || index >= 0) return;
    const { file, index: at } = last.current;
    toast(`“${file.name}” was removed`);
    const next = files[Math.min(at, files.length - 1)];
    if (next) setPlace((place) => ({ ...place, id: next.id }));
    else onClose();
  }, [isPresent, index, files, onClose]);

  useBackHandler(isPresent, onClose);
  useDarkSystemBars(isPresent);

  // The content is in a portal, which mounts in a pass of its own.
  const attachStage = useCallback((node: HTMLDivElement | null) => {
    stage.current = node;
    if (!node) return;
    const measure = () => setViewport({ width: node.clientWidth, height: node.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      stage.current = null;
    };
  }, []);
  const room = useMemo<Size>(
    () =>
      desktop
        ? {
            width: viewport.width - 32,
            height: viewport.height - (viewport.height >= BARS_FIT_FROM ? BARS : 0),
          }
        : viewport,
    [desktop, viewport],
  );

  const step = viewport.width + GAP;
  const rest = useRef(0);
  const settle = useCallback(() => {
    if (reduced) {
      trackX.jump(rest.current);
      dragY.jump(0);
      return;
    }
    animate(trackX, rest.current, springs.pane);
    animate(dragY, 0, springs.smooth);
  }, [reduced, trackX, dragY]);
  const lastStep = useRef(step);
  useLayoutEffect(() => {
    rest.current = -slot * step;
    // A stage of another width only lies elsewhere. It does not travel there.
    if (lastStep.current !== step) trackX.jump(rest.current);
    else if (trackX.get() !== rest.current) settle();
    lastStep.current = step;
  }, [slot, step, trackX, settle]);

  const canPage = (direction: 1 | -1) => index >= 0 && files[index + direction] !== undefined;
  const page = (direction: 1 | -1) => {
    const next = files[index + direction];
    if (!isPresent || index < 0 || !next) return;
    hasPaged.current = true;
    setPlace({ id: next.id, slot: slot + direction });
  };

  const gestures = useStageGestures({
    stage,
    zoom,
    trackX,
    dragY,
    canPage,
    onPage: page,
    onSettle: settle,
    onClose: () => {
      // It goes on the way it was thrown while it fades.
      if (!reduced) animate(dragY, dragY.get() + viewport.height / 4, springs.pane);
      onClose();
    },
    onTap: () => setBare((bare) => !bare),
  });

  useEffect(() => {
    const node = stage.current;
    if (!node || !zoom || !isPresent) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? node.clientHeight : 1;
      const rect = node.getBoundingClientRect();
      zoom.hold();
      // A trackpad's pinch arrives as a wheel with Ctrl held, in smaller steps.
      zoom.zoomBy(Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.002)), {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      });
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [zoom, isPresent]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    setBare(false);
    const target = event.target instanceof Element ? event.target : null;
    // A player that has focus seeks and plays with the same keys.
    if (target?.closest('video, audio')) return;
    const isZoomed = zoom?.isZoomed() ?? false;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [1, 0],
      ArrowRight: [-1, 0],
      ArrowUp: [0, 1],
      ArrowDown: [0, -1],
    };
    const arrow = arrows[event.key];
    if (arrow && isZoomed) zoom?.moveBy({ x: arrow[0] * 80, y: arrow[1] * 80 });
    else if (event.key === 'ArrowLeft') page(-1);
    else if (event.key === 'ArrowRight') page(1);
    else if (event.key === '+' || event.key === '=') zoom?.stepBy(STEP);
    else if (event.key === '-') zoom?.stepBy(1 / STEP);
    else if (event.key === '0') zoom?.reset();
    else if (event.key === ' ' && !target?.closest('button')) {
      const player = content.current?.querySelector<HTMLMediaElement>('video, audio');
      if (!player) return;
      if (player.paused) void player.play().catch(() => {});
      else player.pause();
    } else return;
    event.preventDefault();
  };
  const latestKeyDown = useRef(onKeyDown);
  useLayoutEffect(() => {
    latestKeyDown.current = onKeyDown;
  });
  useEffect(() => {
    if (!isPresent) return;
    const listener = (event: KeyboardEvent) => latestKeyDown.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [isPresent]);

  useEffect(() => {
    if (isPresent) return;
    for (const player of content.current?.querySelectorAll<HTMLMediaElement>('video, audio') ?? [])
      player.pause();
  }, [isPresent]);

  // What is behind shows as a photo is pulled down, and the bars leave first.
  const pulled = useTransform(dragY, [0, 400], [0, 1]);
  const dim = useTransform(pulled, (value) => 1 - value * 0.7);
  const barOpacity = useTransform(pulled, (value) => Math.max(0, 1 - value * 4));
  const shrink = useTransform(pulled, (value) => 1 - value * 0.15);

  const fade = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    transition: reduced ? { duration: 0 } : curves.fade,
  };
  const hidesBars = isBare && file.kind === 'image';
  const slides = [-1, 0, 1].flatMap((by) => {
    const shown = by === 0 ? file : index < 0 ? undefined : files[index + by];
    return shown ? [{ file: shown, slot: slot + by }] : [];
  });

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div className="fixed inset-0 z-[72]" {...fade}>
            <motion.div className="size-full bg-black" style={{ opacity: dim }} />
          </motion.div>
        </Dialog.Overlay>
        <Dialog.Content
          asChild
          ref={content}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            content.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (buttonOf(last.current.file.id) ?? buttonOf(opened.id))?.focus();
          }}
        >
          {/* Dark in both themes, as the bars lie on the photo rather than on the app. */}
          <motion.div
            {...fade}
            data-media-viewer=""
            data-no-swipe=""
            inert={!isPresent}
            className="scheme-dark fixed inset-0 z-[72] select-none overflow-hidden text-foreground outline-none"
          >
            <Dialog.Title className="sr-only">{file.name}</Dialog.Title>
            <div
              ref={attachStage}
              data-media-stage=""
              className={cn(
                'absolute inset-0 touch-none overflow-hidden',
                file.kind === 'image' && 'cursor-zoom-in',
              )}
              {...gestures}
            >
              <motion.div className="size-full" style={{ x: trackX, y: dragY, scale: shrink }}>
                {viewport.width > 0 &&
                  slides.map(({ file: shown, slot: at }) => (
                    <div
                      key={shown.id}
                      data-slide={shown.id}
                      inert={at !== slot}
                      aria-hidden={at !== slot}
                      className="absolute top-0 flex h-full items-center justify-center"
                      style={{ left: at * step, width: viewport.width }}
                    >
                      {shown.kind === 'image' ? (
                        <PhotoSlide
                          file={shown}
                          isCurrent={at === slot}
                          viewport={viewport}
                          room={room}
                          onZoom={setZoom}
                        />
                      ) : (
                        <PlayerSlide
                          file={shown}
                          isCurrent={at === slot}
                          autoPlay={!hasPaged.current}
                          inApp={inApp}
                        />
                      )}
                    </div>
                  ))}
              </motion.div>
            </div>
            <motion.div
              className="pointer-events-none absolute inset-0"
              style={{ opacity: barOpacity }}
            >
              <motion.div
                className={cn(
                  'size-full [&>*]:absolute',
                  !hidesBars && '[&>*]:pointer-events-auto',
                )}
                data-viewer-bars=""
                inert={hidesBars}
                initial={false}
                animate={{ opacity: hidesBars ? 0 : 1 }}
                transition={reduced ? { duration: 0 } : curves.fade}
              >
                <Name file={file} />
                <Bars
                  file={file}
                  desktop={desktop}
                  zoom={zoom}
                  place={files.length > 1 && index >= 0 ? [index + 1, files.length] : null}
                  onPage={page}
                  onClose={onClose}
                />
              </motion.div>
            </motion.div>
          </motion.div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Name({ file }: { file: TaskAttachment }) {
  const [head, tail] = splitName(file.name);
  const about = [
    file.durationMs === null ? null : formatDuration(file.durationMs),
    formatSize(file.size),
    file.width && file.height ? `${file.width} × ${file.height}` : null,
  ];
  return (
    <div className="glass-thick top-[calc(var(--safe-top)+0.75rem)] left-[calc(var(--safe-left)+0.75rem)] max-w-[calc(100%-1.5rem)] select-text rounded-2xl px-3.5 py-2 md:max-w-[calc(100%-9rem)]">
      <p className="flex min-w-0 whitespace-pre font-medium text-sm" title={file.name}>
        <span className="truncate">{head}</span>
        {tail && <span className="shrink-0">{tail}</span>}
      </p>
      <p className="truncate text-muted-foreground text-xs tabular-nums">
        {about.filter(Boolean).join(' · ')}
      </p>
    </div>
  );
}

const bar = 'glass-thick flex items-center rounded-[var(--dock-radius)] p-1';

/** On a phone one bar where the dock is. With more room, closing goes to the corner. */
function Bars({
  file,
  desktop,
  zoom,
  place,
  onPage,
  onClose,
}: {
  file: TaskAttachment;
  desktop: boolean;
  zoom: PhotoZoom | null;
  /** Which one it is, of how many, or null when it is alone. */
  place: [at: number, count: number] | null;
  onPage: (direction: 1 | -1) => void;
  onClose: () => void;
}) {
  const save = canSave(file) && (
    <Control label="Save to device" onClick={() => void saveAttachment(file)}>
      <Download />
    </Control>
  );
  const close = (
    <Control label="Close" onClick={onClose}>
      <X />
    </Control>
  );
  const pager = place && (
    <div className="flex items-center">
      <Control label="Previous file" disabled={place[0] === 1} onClick={() => onPage(-1)}>
        <ChevronLeft />
      </Control>
      <p aria-live="polite" className="min-w-12 text-center font-medium text-sm tabular-nums">
        <span className="sr-only">
          {file.name}, {place[0]} of {place[1]}
        </span>
        <span aria-hidden>
          {place[0]} / {place[1]}
        </span>
      </p>
      <Control label="Next file" disabled={place[0] === place[1]} onClick={() => onPage(1)}>
        <ChevronRight />
      </Control>
    </div>
  );
  if (!desktop)
    return (
      <div
        className={cn(
          bar,
          'inset-x-3 bottom-[var(--dock-rest-bottom)] mx-auto h-[var(--dock-height)] max-w-sm justify-between',
        )}
      >
        <div className="flex w-11">{save}</div>
        {pager}
        {close}
      </div>
    );
  return (
    <>
      {(pager || zoom) && (
        <div
          className={cn(
            bar,
            '-translate-x-1/2 bottom-[var(--dock-rest-bottom)] left-1/2 h-[var(--dock-height)]',
          )}
        >
          {pager}
          {pager && zoom && <span aria-hidden className="mx-1 h-5 w-px bg-border" />}
          {zoom && <ZoomControls zoom={zoom} />}
        </div>
      )}
      <div
        className={cn(
          bar,
          'top-[calc(var(--safe-top)+0.75rem)] right-[calc(var(--safe-right)+0.75rem)]',
        )}
      >
        {save}
        {close}
      </div>
    </>
  );
}

const percentOf = (scale: number) => Math.round(scale * 100);

function ZoomControls({ zoom }: { zoom: PhotoZoom }) {
  const [percent, setPercent] = useState(() => percentOf(zoom.scale.get()));
  useMotionValueEvent(zoom.scale, 'change', (scale) => setPercent(percentOf(scale)));
  useEffect(() => setPercent(percentOf(zoom.scale.get())), [zoom]);
  return (
    <fieldset aria-label="Zoom" className="flex items-center">
      <Control
        label="Zoom out"
        title="Zoom out (−)"
        disabled={percent <= 100}
        onClick={() => zoom.stepBy(1 / STEP)}
      >
        <ZoomOut />
      </Control>
      <button
        type="button"
        aria-label={`Reset zoom, ${percent}%`}
        title="Whole photo (0)"
        className="h-11 min-w-14 rounded-[calc(var(--dock-radius)-0.25rem)] px-1 text-center font-medium text-sm tabular-nums outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/60"
        onClick={() => zoom.reset()}
      >
        {percent}%
      </button>
      <Control
        label="Zoom in"
        title="Zoom in (+)"
        disabled={percent >= percentOf(zoom.max)}
        onClick={() => zoom.stepBy(STEP)}
      >
        <ZoomIn />
      </Control>
    </fieldset>
  );
}

/** A tooltip would take the first Escape for itself, so these have the browser's own. */
function Control({
  label,
  title = label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  title?: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <IconButton
      label={label}
      title={title}
      tooltip={false}
      // Focus stays on it at the last file, where a disabled button would drop it.
      aria-disabled={disabled || undefined}
      onClick={() => !disabled && onClick()}
      className="size-11 rounded-[calc(var(--dock-radius)-0.25rem)] aria-disabled:cursor-default aria-disabled:opacity-35 [&_svg]:size-5"
    >
      {children}
    </IconButton>
  );
}
