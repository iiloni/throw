import { AudioLines, Download, ImageOff, LoaderCircle, RotateCcw, VideoOff } from 'lucide-react';
import { motion } from 'motion/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { type TaskAttachment, useAttachmentSource } from '@/lib/attachments';
import { curves } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { canSave, saveAttachment } from '../TaskFiles/openAttachment';
import { fittedSize, type Size } from './transform';
import { type PhotoZoom, usePhotoZoom } from './usePhotoZoom';
import { useReload } from './useReload';

type SlideProps = {
  file: TaskAttachment;
  /** The one that is looked at. Its neighbours wait beside it with their previews. */
  isCurrent: boolean;
};

/** Says so only once it takes a while, so that a file that is quickly here does not flash it. */
const late = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  transition: { ...curves.fade, delay: 0.6 },
};

const Loading = () => (
  <motion.p {...late} role="status" className="absolute text-foreground/70">
    <span className="sr-only">Loading</span>
    <LoaderCircle aria-hidden className="size-7 animate-spin motion-reduce:animate-none" />
  </motion.p>
);

/** What there is to know of a file whose preview shows, just above the bar. */
const Note = ({ className, children }: { className?: string; children: ReactNode }) => (
  <motion.p
    {...late}
    role="status"
    className={cn(
      'glass-thick pointer-events-none absolute bottom-[calc(var(--dock-rest-bottom)+var(--dock-height)+0.75rem)] flex items-center gap-1.5 rounded-full px-3 py-1.5 text-foreground text-xs [&_svg]:size-3.5',
      className,
    )}
  >
    {children}
  </motion.p>
);
const spinner = <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" />;

/** Why there is nothing to see, and what can be done about it. */
function Problem({
  file,
  icon,
  isBroken,
  onRetry,
}: {
  file: TaskAttachment;
  icon: ReactNode;
  /** It was read and could not be drawn or played, rather than not read. */
  isBroken: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex max-w-sm flex-col items-center gap-4 px-6 text-center text-foreground/80 text-sm [&>svg]:size-10">
      {icon}
      <p role="status">
        {isBroken
          ? `This ${file.kind} could not be shown here. Another app on your device may open it.`
          : `This ${file.kind} is on the server, which does not answer. It will show here once you are back online.`}
      </p>
      {isBroken && (
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="secondary" className="h-11 rounded-full px-4" onClick={onRetry}>
            <RotateCcw /> Try again
          </Button>
          {canSave(file) && (
            <Button
              variant="secondary"
              className="h-11 rounded-full px-4"
              onClick={() => void saveAttachment(file)}
            >
              <Download /> Save to device
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function PhotoSlide({
  file,
  isCurrent,
  viewport,
  room,
  onZoom,
}: SlideProps & {
  viewport: Size;
  /** The part of the viewport that a whole photo keeps to. */
  room: Size;
  /** Hands over the controls of the photo that is looked at. */
  onZoom: (zoom: PhotoZoom | null) => void;
}) {
  const [wasCurrent, setWasCurrent] = useState(isCurrent);
  if (isCurrent && !wasCurrent) setWasCurrent(true);
  const preview = useAttachmentSource(file, 'preview');
  const original = useAttachmentSource(file, wasCurrent ? 'original' : 'preview');
  const { hasFailed, onError, reload } = useReload(original);
  const [drawn, setDrawn] = useState<string | null>(null);
  const [brokenPreview, setBrokenPreview] = useState<string | null>(null);
  const [natural, setNatural] = useState<Size | null>(null);
  const isDrawn = drawn !== null && drawn === original.url;
  const underlay = !isDrawn && preview.url !== brokenPreview ? preview.url : null;

  // The server's measure keeps the photo in place while the original takes over from its preview.
  const { width, height } = file;
  const image = useMemo(
    () => (width && height ? { width, height } : natural),
    [width, height, natural],
  );
  const fitted = useMemo(
    () => (image ? fittedSize(image, room) : { width: 0, height: 0 }),
    [image, room],
  );
  const { zoom, x, y } = usePhotoZoom(image, fitted, viewport);
  useEffect(() => {
    if (!isCurrent) return zoom.reset();
    onZoom(zoom);
    return () => onZoom(null);
  }, [isCurrent, zoom, onZoom]);

  const measure = ({ naturalWidth, naturalHeight }: HTMLImageElement) => {
    // A drawing without a size of its own fills the room.
    const size = naturalWidth && naturalHeight;
    setNatural(size ? { width: naturalWidth, height: naturalHeight } : room);
  };
  const src = hasFailed || original.url === underlay ? null : original.url;
  const isMissing = original.state === 'unavailable' && wasCurrent;
  return (
    <>
      <motion.div
        data-photo=""
        className="relative shrink-0 [&>img]:absolute [&>img]:inset-0 [&>img]:size-full [&>img]:max-w-none [&>img]:object-contain"
        style={{ x, y, scale: zoom.scale, width: fitted.width, height: fitted.height }}
      >
        {underlay && (
          <img
            src={underlay}
            alt={src ? '' : file.name}
            draggable={false}
            onLoad={(event) => !natural && measure(event.currentTarget)}
            onError={() => setBrokenPreview(underlay)}
          />
        )}
        {src && (
          <img
            src={src}
            alt={file.name}
            draggable={false}
            onError={onError}
            onLoad={(event) => {
              const element = event.currentTarget;
              measure(element);
              const show = () => setDrawn(src);
              // Decoded first, so that the preview does not blink out ahead of it.
              if (typeof element.decode === 'function') void element.decode().then(show, show);
              else show();
            }}
            style={{ opacity: isDrawn ? 1 : 0 }}
          />
        )}
      </motion.div>
      {!isDrawn &&
        !underlay &&
        (hasFailed || isMissing ? (
          <Problem
            file={file}
            icon={<ImageOff aria-hidden />}
            isBroken={hasFailed}
            onRetry={reload}
          />
        ) : (
          <Loading />
        ))}
      {isCurrent && !isDrawn && underlay && underlay !== original.url && (
        <Note>
          {hasFailed ? (
            'Only a preview can be shown'
          ) : isMissing ? (
            'Only a preview is here while offline'
          ) : (
            <>{spinner} Loading full size</>
          )}
        </Note>
      )}
    </>
  );
}

export function PlayerSlide({
  file,
  isCurrent,
  autoPlay,
  inApp,
}: SlideProps & {
  autoPlay: boolean;
  /** In the Android app, whose web view has no full screen of its own to offer. */
  inApp: boolean;
}) {
  const [wasCurrent, setWasCurrent] = useState(isCurrent);
  if (isCurrent && !wasCurrent) setWasCurrent(true);
  const isVideo = file.kind === 'video';
  const preview = useAttachmentSource(file, 'preview');
  const source = useAttachmentSource(file, wasCurrent ? 'original' : 'preview');
  const { hasFailed, onError, reload } = useReload(source);
  /** Where a player whose link expired goes on with the next one. */
  const resume = useRef<{ at: number; isPlaying: boolean } | null>(null);
  const url = source.url;
  const player = useCallback(
    (node: HTMLMediaElement | null) => {
      if (!node) return;
      // Strict Mode attaches the same element again after it was let go of.
      if (url && node.getAttribute('src') !== url) node.src = url;
      return () => {
        node.pause();
        // Otherwise it goes on reading a file that nobody watches.
        node.removeAttribute('src');
        node.load();
      };
    },
    [url],
  );
  const poster = isVideo ? preview.url : null;
  const isPlayable = isCurrent && url !== null && !hasFailed;
  const media = isPlayable && {
    ref: player,
    src: url,
    controls: true,
    autoPlay,
    'aria-label': file.name,
    // The viewer saves, under the file's name.
    controlsList: inApp ? 'nodownload nofullscreen' : 'nodownload',
    onError: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const { currentTime, paused } = event.currentTarget;
      if (currentTime > 0) resume.current = { at: currentTime, isPlaying: !paused };
      onError();
    },
    onLoadedMetadata: (event: React.SyntheticEvent<HTMLMediaElement>) => {
      const from = resume.current;
      resume.current = null;
      if (!from) return;
      event.currentTarget.currentTime = from.at;
      if (from.isPlaying) void event.currentTarget.play().catch(() => {});
    },
  };
  const isMissing = isCurrent && source.state === 'unavailable';
  return (
    <div className="absolute inset-x-0 top-[calc(var(--safe-top)+4.5rem)] bottom-[calc(var(--dock-rest-bottom)+var(--dock-height)+0.75rem)] flex flex-col items-center justify-center gap-6 md:inset-x-8">
      {hasFailed || isMissing ? (
        <Problem
          file={file}
          icon={isVideo ? <VideoOff aria-hidden /> : <AudioLines aria-hidden />}
          isBroken={hasFailed}
          onRetry={reload}
        />
      ) : isVideo ? (
        media ? (
          <video
            {...media}
            poster={poster ?? undefined}
            playsInline
            className="size-full rounded-lg object-contain outline-none"
          />
        ) : (
          <>
            {poster && (
              <img src={poster} alt="" draggable={false} className="size-full object-contain" />
            )}
            {isCurrent &&
              (poster ? <Note className="bottom-0">{spinner} Loading</Note> : <Loading />)}
          </>
        )
      ) : (
        <>
          <AudioLines aria-hidden className="size-16 text-foreground/60" />
          <div className="flex h-14 w-full max-w-lg items-center justify-center px-4">
            {media ? <audio {...media} className="w-full" /> : isCurrent && <Loading />}
          </div>
        </>
      )}
    </div>
  );
}
