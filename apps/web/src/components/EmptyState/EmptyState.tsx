import type { LucideIcon } from 'lucide-react';
import { motion } from 'motion/react';
import type { ReactNode } from 'react';
import { useEntryMotion } from '@/lib/entryMotion';
import { cn } from '@/lib/utils';

export function EmptyState({
  icon: Icon,
  title,
  children,
  compact = false,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  /** Smaller, for a sidebar's narrow list. */
  compact?: boolean;
}) {
  const entry = useEntryMotion(`empty:${title}`, true, 60);
  return (
    <motion.div
      style={entry}
      className={cn(
        'flex flex-col items-center px-6 text-center',
        compact ? 'gap-2 pt-12' : 'gap-3 pt-16',
      )}
    >
      <span
        className={cn(
          'flex items-center justify-center bg-foreground/[0.06] text-muted-foreground',
          compact ? 'size-12 rounded-2xl' : 'size-16 rounded-3xl',
        )}
      >
        <Icon className={compact ? 'size-5' : 'size-7'} aria-hidden />
      </span>
      <h2
        className={cn(
          'font-display font-semibold tracking-[-0.01em]',
          compact ? 'text-base' : 'text-xl',
        )}
      >
        {title}
      </h2>
      {children && <div className="max-w-xs text-muted-foreground text-sm">{children}</div>}
    </motion.div>
  );
}
