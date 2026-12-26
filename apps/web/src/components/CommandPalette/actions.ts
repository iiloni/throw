import type { Project, Status } from '@throw/shared';
import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useShell } from '@/components/AppShell/shell';
import { presetTaskOrigin } from '@/components/Board/taskTransition';
import { useStatuses } from '@/lib/collections';
import { haptics } from '@/lib/haptics';
import { saveShare } from '@/lib/incomingShares';
import type { ShareDraft } from '@/lib/shareDraft';
import { useAwaitingSync } from '@/lib/syncStatus';
import { createTask, type NewTask } from '@/lib/tasks';

export const MAX_TITLE = 500;

/**
 * Closes a panel inside the content (the scope or project list) before the surface holding
 * it closes, returning whether it did. The surface, not the content, owns Escape and Back.
 */
export type Dismiss = RefObject<(() => boolean) | null>;

export type CreateOptions = {
  /** Open the created task right away; false closes capture and stays on the board. */
  open?: boolean;
  /** Allow creating a task with an empty title, such as expanding an empty draft. */
  allowEmptyTitle?: boolean;
  /** Haptic feedback on creation; defaults to `success`. */
  haptic?: 'success' | 'toggle';
  /** The share this saves, and its description (ADR 0026). */
  share?: { id: string; notes: string };
  /** What the opened task's screen grows out of, such as quick capture's card. */
  origin?: HTMLElement | null;
};

export type PaletteActions = {
  openTask: (projectId: string, taskId: string, created?: boolean) => void;
  jump: (project: Project) => void;
  /** Goes to the workspace's Activity (THR-267). */
  goActivity: () => void;
  /**
   * Creates the task (opening it by default, or staying on the board when `open: false`), or
   * returns why it could not. Without a status it lands in the backlog's default.
   */
  create: (
    projectId: string | undefined,
    title: string,
    fields?: Pick<NewTask, 'statusId' | 'priority' | 'primaryTagId' | 'secondaryTagIds'>,
    options?: CreateOptions,
  ) => string | null;
  statuses: Status[];
  awaitingStatuses: boolean;
};

/** Focuses the open surface's input; one leaving alongside it has disabled its own. */
export function focusPaletteInput() {
  document
    .querySelector<HTMLElement>('[data-palette-input]:not(:disabled)')
    ?.focus({ preventScroll: true });
}

export function backlogOf(statuses: readonly Status[], projectId: string | undefined) {
  return statuses.find((s) => s.projectId === projectId && s.category === 'backlog' && s.isDefault);
}

/** What search and capture do, taken once however many times they are chosen. */
export function usePaletteActions({
  share,
  onClose,
  onOpenTask,
  onAction,
}: {
  share?: ShareDraft;
  onClose: () => void;
  onOpenTask: (projectId: string, taskId: string, created?: boolean) => void;
  onAction: (destination: 'task' | 'project') => void;
}): PaletteActions {
  const shell = useShell();
  const taken = useRef(false);
  const shareId = share?.id;
  // Another share is another thing to save.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs for each share
  useLayoutEffect(() => {
    taken.current = false;
  }, [shareId]);
  const { statuses, isLoading } = useStatuses();
  const awaitingStatuses = useAwaitingSync(isLoading, statuses.length);

  function openTask(projectId: string, taskId: string, created = false) {
    if (taken.current) return;
    taken.current = true;
    onAction('task');
    onClose();
    onOpenTask(projectId, taskId, created);
  }

  return {
    statuses,
    awaitingStatuses,
    openTask,
    jump(project) {
      if (taken.current) return;
      taken.current = true;
      onAction('project');
      onClose();
      shell.selectProject(project.workspaceId, project.id);
      document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
    },
    goActivity() {
      if (taken.current) return;
      taken.current = true;
      onAction('project');
      onClose();
      shell.goActivity();
      document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
    },
    create(projectId, title, fields = {}, options = {}) {
      if (taken.current) return null;
      const { open = true, allowEmptyTitle = false, haptic = 'success', share, origin } = options;
      const trimmed = title.trim();
      if (!trimmed && !allowEmptyTitle) return null;
      if (trimmed.length > MAX_TITLE) return 'Use 500 characters or fewer.';
      if (!projectId) return 'Choose a project.';
      if (!fields.statusId && !backlogOf(statuses, projectId))
        return awaitingStatuses
          ? 'Loading statuses…'
          : 'Connect to load this project’s backlog before capturing.';
      try {
        const task = { ...fields, title: trimmed };
        const taskId = share
          ? saveShare(share.id, projectId, share.notes, task)
          : createTask(projectId, task);
        taken.current = true;
        if (haptic === 'toggle') haptics.toggle();
        else haptics.success();
        if (open) {
          if (origin) presetTaskOrigin(taskId, origin);
          onAction('task');
          onClose();
          onOpenTask(projectId, taskId, true);
        } else {
          onClose();
        }
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : 'Could not create the task. Try again.';
      }
    },
  };
}
