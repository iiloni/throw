import { motion } from 'motion/react';
import { ShellMenu } from '@/components/AppShell/ShellMenu';
import { useShell } from '@/components/AppShell/shell';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { SyncIndicator } from '@/components/SyncIndicator/SyncIndicator';
import { useSettingsSwipeY } from '@/lib/settingsSwipe';

/** Catch's centred display title and quiet corner controls, without note selection or scroll collapse. */
export function PageHeader({ desktop }: { desktop: boolean }) {
  const shell = useShell();
  const title = shell.settings
    ? 'Settings'
    : shell.crossBoard
      ? 'All projects'
      : shell.activity
        ? 'Activity'
        : (shell.project?.name ?? shell.workspace?.name ?? 'Throw');
  const swipeY = useSettingsSwipeY();
  return (
    <motion.header
      data-page-header=""
      // A pull on phone settings moves the whole page, its title too, as Catch's header rides it.
      style={shell.settings && !desktop ? { y: swipeY } : undefined}
      className="relative px-5 pt-[calc(var(--safe-top)+1rem)] pb-4 md:px-8 md:pt-[calc(var(--safe-top)+2rem)] md:pb-6"
    >
      <div className="flex h-8 items-center justify-between gap-3 text-xs text-muted-foreground">
        {/* The rail carries the brand on wide screens. */}
        <span className="truncate">{desktop ? null : shell.workspace?.name}</span>
        <SyncIndicator />
      </div>
      <div className="mt-3 flex min-w-0 items-center gap-3">
        {desktop && !shell.settings && shell.project && (
          <span
            data-color={shell.project.color}
            className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-tint text-tint-accent"
          >
            <ProjectIcon name={shell.project.icon} className="size-6" />
          </span>
        )}
        <h1
          aria-label={title}
          className="min-w-0 flex-1 font-display font-extrabold text-[clamp(1.5rem,3vw,2.625rem)] leading-tight tracking-[-0.03em]"
        >
          {desktop ? (
            <span data-shell-title tabIndex={-1} className="block truncate outline-none">
              {title}
            </span>
          ) : (
            <ShellMenu phone />
          )}
        </h1>
      </div>
    </motion.header>
  );
}
