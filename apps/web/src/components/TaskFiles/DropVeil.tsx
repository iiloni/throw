import { Paperclip } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

/** Over what takes the files held above it, and says so. The pointer passes through. */
export function DropVeil({
  shown,
  label,
  className,
}: {
  shown: boolean;
  label: string;
  className?: string;
}) {
  const reduced = useReducedMotion();
  return (
    <AnimatePresence>
      {shown && (
        <motion.div
          data-drop-veil=""
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={curves.fade}
          className={cn(
            'pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-3xl border-2 border-brand border-dashed bg-brand/10',
            className,
          )}
        >
          <motion.p
            initial={reduced ? false : { scale: 0.92 }}
            animate={{ scale: 1 }}
            transition={springs.snappy}
            className="glass-thick flex max-w-[90%] items-center gap-2 rounded-full px-4 py-2.5 font-medium text-sm"
          >
            <Paperclip aria-hidden className="size-4 shrink-0 text-brand-link" />
            <span className="truncate">{label}</span>
          </motion.p>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
