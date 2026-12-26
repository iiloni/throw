import { attachmentKind } from '@throw/shared';
import { AudioLines, File as FileIcon, Image as ImageIcon, Video, X } from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { useEffect, useState } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { formatSize } from '@/lib/fileSize';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { hasArrived, type ListedFile } from '@/lib/stagedFiles';
import { cn } from '@/lib/utils';
import { splitName } from './fileText';

const kindIcon = { image: ImageIcon, video: Video, audio: AudioLines, file: FileIcon };

/** The files that a comment or task being written will have, each with a cross to leave it out. */
export function StagedFiles({
  files,
  onLeaveOut,
  className,
}: {
  files: readonly ListedFile[];
  onLeaveOut: (id: string) => void;
  className?: string;
}) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {files.length > 0 && (
        <motion.div
          initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={reduced ? curves.fade : { height: springs.pane, opacity: curves.fade }}
          style={{ overflow: 'clip' }}
          className={className}
        >
          <ul
            aria-label="Files to attach"
            className="-mx-0.5 flex max-h-44 flex-wrap gap-1.5 overflow-y-auto px-0.5 pt-2 pb-0.5"
          >
            <AnimatePresence initial={false}>
              {files.map((staged) => (
                <Staged key={staged.id} staged={staged} onLeaveOut={onLeaveOut} />
              ))}
            </AnimatePresence>
          </ul>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function Staged({ staged, onLeaveOut }: { staged: ListedFile; onLeaveOut: (id: string) => void }) {
  const { id, file } = staged;
  const picture = hasArrived(staged) ? staged.file : null;
  const isPresent = useIsPresent();
  const reduced = useReducedMotion();
  const kind = attachmentKind(file.type);
  const Icon = kindIcon[kind];
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (kind !== 'image' || !picture) return;
    const made = URL.createObjectURL(picture);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [picture, kind]);
  const [head, tail] = splitName(file.name);
  return (
    <motion.li
      inert={!isPresent}
      initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
      transition={reduced ? curves.fade : { ...springs.snappy, opacity: curves.fade }}
      className="flex min-w-0 max-w-full items-center gap-2 rounded-xl bg-foreground/[0.05] p-1 text-xs sm:max-w-60"
    >
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-foreground/[0.06] text-muted-foreground"
      >
        {url ? (
          <img
            src={url}
            alt=""
            draggable={false}
            decoding="async"
            // Such as a HEIC photo, which few browsers draw.
            onError={() => setUrl(null)}
            className="size-full object-cover"
          />
        ) : (
          <Icon className="size-4" />
        )}
      </span>
      <span className="min-w-0">
        <span className="flex whitespace-pre font-medium">
          <span className="truncate">{head}</span>
          <span className="shrink-0">{tail}</span>
        </span>
        <span className="block text-muted-foreground tabular-nums">
          {file.size === null ? 'Getting it…' : formatSize(file.size)}
        </span>
      </span>
      <IconButton
        label={`Leave out ${file.name}`}
        tooltip={false}
        className={cn(
          'size-7 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-9 [&_svg]:size-3.5',
        )}
        onClick={() => {
          haptics.selection();
          onLeaveOut(id);
        }}
      >
        <X />
      </IconButton>
    </motion.li>
  );
}
