import {
  type Priority,
  type Size,
  type Status,
  sizeLabel,
  type Task,
  taskTagColor,
} from '@throw/shared';
import { Bell, BellRing, Flag, MoreHorizontal, Paperclip, Scaling, Tag } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type KeyboardEventHandler, type ReactNode, useEffect, useMemo } from 'react';
import { PriorityGlyph, StatusGlyph } from '@/components/Board/glyphs';
import { type Project, priorityName } from '@/components/Board/model';
import { leaveTask } from '@/components/Board/state';
import type { TaskDrawerContent } from '@/components/Board/taskContent';
import { touchEditor } from '@/components/DescriptionEditor/editorControls';
import { type ControlProps, DockControl } from '@/components/DockControl/DockControl';
import { FormattingBar } from '@/components/FormattingBar/FormattingBar';
import { ReminderPanel } from '@/components/ReminderPanel/ReminderPanel';
import { AttachPanel, useSeparatePickers } from '@/components/TaskFiles/AttachButton';
import { RenameFilePanel } from '@/components/TaskFiles/RenameFile';
import { GithubLinkPicker } from '@/components/TaskGithubLinks/GithubLinkPicker';
import { useCanLinkGithub } from '@/components/TaskGithubLinks/useCanLinkGithub';
import { RelationPicker } from '@/components/TaskRelations/TaskRelations';
import { attachToTask } from '@/lib/attachFiles';
import { attachmentLimits } from '@/lib/attachmentLimits';
import { useTags, useTaskReminder, useTasks, useTaskTags } from '@/lib/collections';
import {
  useAttachmentsSupport,
  useRemindersSupport,
  useTaskSizeSupport,
} from '@/lib/compatibility';
import { springs } from '@/lib/motion';
import { pickFiles } from '@/lib/pickFiles';
import { isReminderPast, reminderLabel, useReminderClock } from '@/lib/reminderFormat';
import { type ShortcutId, useShortcut } from '@/lib/shortcuts';
import { parentCandidates } from '@/lib/tasks';
import { ParentPicker } from './ParentPicker';
import { TaskActions } from './TaskActions';
import { PriorityPicker, SizePicker, StatusPicker, TaskTagsPicker } from './TaskPickers';

export type TaskPanel =
  | 'status'
  | 'priority'
  | 'size'
  | 'tags'
  | 'reminder'
  | 'relations'
  | 'github'
  | 'parent'
  | 'files'
  | 'rename-file'
  | 'more';
/**
 * The panels that link the task to something (another task, GitHub, a parent), and the one that
 * renames a file. They have no dock control of their own and are opened from More or the task
 * itself.
 */
export type LinkPanel = 'relations' | 'github' | 'parent' | 'rename-file';
export type DockPanel = Exclude<TaskPanel, LinkPanel>;

export const isLinkPanel = (panel: TaskPanel): panel is LinkPanel =>
  panel === 'relations' || panel === 'github' || panel === 'parent' || panel === 'rename-file';
/** Panels that scroll their own lists beneath fixed controls. */
export const scrollsItself = (panel: TaskPanel) =>
  isLinkPanel(panel) || panel === 'tags' || panel === 'reminder';

export const panelTitle: Record<TaskPanel, string> = {
  status: 'Status',
  priority: 'Priority',
  size: 'Size',
  tags: 'Tags',
  reminder: 'Reminder',
  relations: 'Link a task',
  github: 'Link to GitHub',
  parent: 'Move under a task',
  files: 'Attach files',
  'rename-file': 'Rename file',
  more: 'More',
};

const OPEN_PANEL_EVENT = 'throw:open-task-panel';

type OpenPanelDetail = {
  taskId: string;
  panel: TaskPanel;
  trigger?: HTMLElement | null;
};

/**
 * Opens a task panel from outside the dock (for example, an inline “Link a task” button in the
 * Links tab or side column). Both the desktop `TaskDrawer` and the phone drawer listen for it.
 */
export function openTaskPanel(taskId: string, panel: TaskPanel, trigger?: HTMLElement | null) {
  window.dispatchEvent(
    new CustomEvent<OpenPanelDetail>(OPEN_PANEL_EVENT, { detail: { taskId, panel, trigger } }),
  );
}

/** Subscribes a task's dock host to `openTaskPanel` requests for that task. */
export function useOpenTaskPanel(
  taskId: string,
  onRequest: (panel: TaskPanel, trigger?: HTMLElement | null) => void,
) {
  useEffect(() => {
    const listener = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as OpenPanelDetail | undefined;
      if (!detail || detail.taskId !== taskId) return;
      onRequest(detail.panel, detail.trigger);
    };
    window.addEventListener(OPEN_PANEL_EVENT, listener);
    return () => window.removeEventListener(OPEN_PANEL_EVENT, listener);
  }, [taskId, onRequest]);
}

function tagSummary(tags: { primary: string | null; secondary: string[] }) {
  const names = [
    ...(tags.primary ? [tags.primary] : []),
    ...tags.secondary.filter((name) => name !== tags.primary),
  ];
  return names.join(', ') || 'none';
}

/** The task's controls, as Catch's note toolbar: the pane drawer's header, or a phone's dock. */
export function TaskControls({
  task,
  statuses,
  project,
  onOpen,
  controlProps,
  tooltips = true,
}: {
  task: Task;
  statuses: Status[];
  project: Project;
  onOpen(panel: DockPanel, element: HTMLButtonElement): void;
  controlProps(panel: DockPanel): ControlProps;
  tooltips?: boolean;
}) {
  const sizeSupported = useTaskSizeSupport();
  const remindersSupported = useRemindersSupport();
  const attachmentsSupported = useAttachmentsSupport();
  const separatePickers = useSeparatePickers();
  const reminder = useTaskReminder(task.id);
  // A reminder's time passing changes how its control reads.
  useReminderClock();
  // The open task's keys press its own controls, so a panel opens as a tap would open it.
  useShortcut('taskStatus', () => pressControl(task.id, 'status'));
  useShortcut('taskPriority', () => pressControl(task.id, 'priority'));
  useShortcut('taskSize', () => pressControl(task.id, 'size'));
  useShortcut('taskTags', () => pressControl(task.id, 'tags'));
  useShortcut('taskLink', () => openTaskPanel(task.id, 'relations'));
  const { tags } = useTags(task.projectId);
  const { taskTags } = useTaskTags(task.id);
  const secondary = new Set(taskTags.map((row) => row.tagId));
  return (
    <ControlButtons
      status={statuses.find((row) => row.id === task.statusId)}
      priority={task.priority}
      size={sizeSupported ? (task.size ?? null) : undefined}
      project={project}
      tags={
        tags.length > 0
          ? {
              primary: tags.find((tag) => tag.id === task.primaryTagId)?.name ?? null,
              secondary: tags
                .filter((tag) => secondary.has(tag.id))
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((tag) => tag.name),
              color: taskTagColor(task, tags),
            }
          : null
      }
      reminder={
        remindersSupported
          ? reminder && !isReminderPast(reminder)
            ? { label: reminderLabel(reminder) }
            : null
          : undefined
      }
      attach={attachmentsSupported ? { panel: separatePickers } : undefined}
      onOpen={(panel, element) => {
        if (panel !== 'files' || separatePickers) return onOpen(panel, element);
        // A computer's own window picks photos and files alike.
        void attachmentLimits(task.workspaceId);
        void pickFiles('files').then((files) => attachToTask(task, files));
      }}
      controlProps={controlProps}
      tooltips={tooltips}
      shortcutsFor={task.id}
      more
    />
  );
}

const PANEL_SHORTCUTS = {
  status: 'taskStatus',
  priority: 'taskPriority',
  size: 'taskSize',
  tags: 'taskTags',
} as const satisfies Partial<Record<DockPanel, ShortcutId>>;

/**
 * Presses the open task's control for a panel, as a shortcut does, then takes focus into the
 * panel it opens: to the option chosen, or its first field. False when it has no such control.
 */
function pressControl(taskId: string, panel: DockPanel) {
  // A subtask's pane can lie over its parent's, which stays to go back to.
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>(
      `[data-task-drawer] [data-task-control="${panel}"][data-task-for="${CSS.escape(taskId)}"]`,
    ),
  ].find((item) => !item.closest('[inert]'));
  if (!button) return false;
  const opening = button.getAttribute('aria-expanded') !== 'true';
  button.focus({ preventScroll: true });
  button.click();
  const id = button.getAttribute('aria-controls');
  if (!opening || !id) return;
  requestAnimationFrame(() => {
    document
      .getElementById(id)
      ?.querySelector<HTMLElement>(
        'input:checked, [aria-checked="true"], input:not([type="radio"]), button, [tabindex="0"]',
      )
      ?.focus({ preventScroll: true });
  });
}

/**
 * The control buttons themselves, for a task or one still being written: status, priority,
 * optional size, unified tags (tinted with the primary tag's color when the project has tags),
 * and an open task's reminder, files and actions.
 */
export function ControlButtons({
  status,
  priority,
  size,
  project,
  tags,
  reminder,
  attach,
  onOpen,
  controlProps,
  tooltips = true,
  shortcutsFor,
  more = false,
}: {
  status: Status | undefined;
  priority: Priority;
  size?: Size | null;
  project: Project;
  /** With no tags in the project there is nothing to pick; the tag manager makes the first. */
  tags: { primary: string | null; secondary: string[]; color: string | null } | null;
  /**
   * The signed-in user's reminder (ADR 0021): one still to ring, none (null), or no control
   * at all where the server keeps no reminders (undefined).
   */
  reminder?: { label: string } | null;
  /** Attaches files, absent where it cannot. With a `panel` it asks which picker to open. */
  attach?: { panel: boolean };
  onOpen(panel: DockPanel, element: HTMLButtonElement): void;
  controlProps(panel: DockPanel): ControlProps;
  tooltips?: boolean;
  /** The open task whose own controls these are: their keys press them and show in tooltips. */
  shortcutsFor?: string;
  more?: boolean;
}) {
  const keys = (panel: keyof typeof PANEL_SHORTCUTS) =>
    shortcutsFor
      ? {
          shortcut: PANEL_SHORTCUTS[panel],
          'data-task-control': panel,
          'data-task-for': shortcutsFor,
        }
      : {};
  return (
    // Seven controls sit closer, which keeps each a 44 px target on a 360 px phone.
    <div className="grid h-[var(--dock-height)] w-full auto-cols-fr grid-flow-col gap-1 p-1 has-[>:nth-child(7)]:gap-0.5">
      <DockControl
        label={`Status: ${status?.name ?? 'Pending'}. Change`}
        tooltip={tooltips}
        {...controlProps('status')}
        {...keys('status')}
        onOpen={(element) => onOpen('status', element)}
      >
        <StatusGlyph category={status?.category ?? 'backlog'} color={status?.color} />
      </DockControl>
      <DockControl
        label={`Priority: ${priorityName(project, priority)}. Change`}
        tooltip={tooltips}
        {...controlProps('priority')}
        {...keys('priority')}
        onOpen={(element) => onOpen('priority', element)}
      >
        {priority === 3 ? (
          <Flag />
        ) : (
          <PriorityGlyph priority={priority} name={priorityName(project, priority)} />
        )}
      </DockControl>
      {size !== undefined && (
        <DockControl
          label={`Size: ${size === null ? 'none' : sizeLabel(size)}. Change`}
          tooltip={tooltips}
          {...controlProps('size')}
          {...keys('size')}
          onOpen={(element) => onOpen('size', element)}
        >
          {size === null ? (
            <Scaling />
          ) : (
            <span className="font-semibold text-sm">{sizeLabel(size)}</span>
          )}
        </DockControl>
      )}
      {tags && (
        <DockControl
          label={`Tags: ${tagSummary(tags)}. Change`}
          tooltip={tooltips}
          {...controlProps('tags')}
          {...keys('tags')}
          onOpen={(element) => onOpen('tags', element)}
        >
          <Tag
            data-color={tags.color ?? undefined}
            className={tags.color ? 'text-tint-accent' : ''}
          />
        </DockControl>
      )}
      {reminder !== undefined && (
        <DockControl
          label={reminder ? `${reminder.label}. Change` : 'Set a reminder'}
          tooltip={tooltips}
          {...controlProps('reminder')}
          {...(shortcutsFor
            ? { 'data-task-control': 'reminder', 'data-task-for': shortcutsFor }
            : {})}
          onOpen={(element) => onOpen('reminder', element)}
        >
          {reminder ? <BellRing className="text-primary" /> : <Bell />}
        </DockControl>
      )}
      {attach && (
        <DockControl
          label="Attach files"
          tooltip={tooltips}
          {...(attach.panel ? controlProps('files') : {})}
          {...(shortcutsFor ? { 'data-task-control': 'files', 'data-task-for': shortcutsFor } : {})}
          onOpen={(element) => onOpen('files', element)}
        >
          <Paperclip />
        </DockControl>
      )}
      {more && (
        <DockControl
          label="More task actions"
          tooltip={tooltips}
          {...controlProps('more')}
          onOpen={(element) => onOpen('more', element)}
        >
          <MoreHorizontal />
        </DockControl>
      )}
    </div>
  );
}

export function TaskPanelContent({
  panel,
  task,
  statuses,
  project,
  onDone,
  onLink,
  onClose,
}: {
  panel: TaskPanel;
  task: Task;
  statuses: Status[];
  project: Project;
  onDone(): void;
  onLink(panel: LinkPanel): void;
  /** Shown as a corner close button inside panels that have no dock tab (e.g. desktop relations). */
  onClose?: () => void;
}) {
  if (panel === 'status') return <StatusPicker task={task} statuses={statuses} onPicked={onDone} />;
  if (panel === 'priority')
    return <PriorityPicker task={task} project={project} onPicked={onDone} />;
  if (panel === 'size') return <SizePicker task={task} onPicked={onDone} />;
  if (panel === 'tags') return <TaskTagsPicker task={task} />;
  if (panel === 'reminder') return <TaskReminderPanel task={task} onDone={onDone} />;
  if (panel === 'relations')
    return <RelationPicker task={task} onPicked={onDone} onClose={onClose} />;
  if (panel === 'github')
    return <GithubLinkPicker task={task} onPicked={onDone} onClose={onClose} />;
  if (panel === 'parent') return <ParentPicker task={task} onPicked={onDone} onClose={onClose} />;
  if (panel === 'files') return <AttachFilesPanel task={task} onDone={onDone} />;
  if (panel === 'rename-file') return <RenameFilePanel onDone={onDone} onClose={onClose} />;
  return <MorePanel task={task} statuses={statuses} onDone={onDone} onLink={onLink} />;
}

/** Picks photos or files for the task, on a touch screen. */
function AttachFilesPanel({ task, onDone }: { task: Task; onDone(): void }) {
  // Asked for while the user picks, so that a file too large is refused at once.
  useEffect(() => void attachmentLimits(task.workspaceId), [task.workspaceId]);
  return (
    <AttachPanel
      onPick={(files) => {
        onDone();
        void attachToTask(task, files);
      }}
    />
  );
}

/** The signed-in user's reminder on the task, set or changed in the dock. */
function TaskReminderPanel({ task, onDone }: { task: Task; onDone(): void }) {
  const reminder = useTaskReminder(task.id);
  const { tags } = useTags(task.projectId);
  return (
    <ReminderPanel
      task={task}
      reminder={reminder}
      color={taskTagColor(task, tags)}
      onDone={onDone}
    />
  );
}

function MorePanel({
  task,
  statuses,
  onDone,
  onLink,
}: {
  task: Task;
  statuses: Status[];
  onDone(): void;
  onLink(panel: LinkPanel): void;
}) {
  const canLinkGithub = useCanLinkGithub(task.projectId);
  const { tasks } = useTasks();
  const canMoveUnder = useMemo(() => parentCandidates(task, tasks).length > 0, [task, tasks]);
  return (
    <TaskActions
      task={task}
      statuses={statuses}
      onDone={onDone}
      onLink={() => onLink('relations')}
      onLinkGithub={canLinkGithub ? () => onLink('github') : undefined}
      onMoveUnder={canMoveUnder ? () => onLink('parent') : undefined}
    />
  );
}

/** Connects `openTaskPanel` requests to the phone drawer's `onPage` callback. */
function TaskPanelBridge({
  taskId,
  onPage,
}: {
  taskId: string;
  onPage(page: TaskPanel | null): void;
}) {
  useOpenTaskPanel(taskId, (panel) => onPage(panel));
  return null;
}

/**
 * An open task on a phone, as the shell's drawer shows it (ADR 0009): its controls are the
 * dock, and act as tabs over a page holding the picker or actions, with the dock above it.
 * Non-tab pages (Link a task, Link to GitHub) open with the drawer's own titled header and
 * close button.
 */
export function taskDrawerContent({
  task,
  statuses,
  project,
  page,
  onPage,
}: {
  task: Task;
  statuses: Status[];
  project: Project;
  page: TaskPanel | null;
  onPage(page: TaskPanel | null): void;
}): TaskDrawerContent {
  const closePage = () => onPage(null);
  return {
    dock: (
      <div data-task-drawer="">
        <TaskPanelBridge taskId={task.id} onPage={onPage} />
        <TaskDockRow
          onKeyDown={(event) => {
            // The dock belongs to the open task, so Escape there leaves it as it does in it. With
            // a panel open, the drawer takes Escape to close the panel.
            if (event.key !== 'Escape' || event.defaultPrevented || page) return;
            event.preventDefault();
            leaveTask();
          }}
        >
          <TaskControls
            task={task}
            statuses={statuses}
            project={project}
            onOpen={(panel) => onPage(panel === page ? null : panel)}
            controlProps={(panel) => ({ 'aria-expanded': panel === page })}
            tooltips={false}
          />
        </TaskDockRow>
      </div>
    ),
    page: page && {
      key: page,
      title: panelTitle[page],
      fit: true,
      dock: !isLinkPanel(page),
      content: scrollsItself(page) ? (
        // Own scroller inside the picker so its bottom controls stay pinned above the safe
        // area or keyboard and the sheet never clips off the top when the keyboard rises.
        <div className="flex max-h-[calc(100dvh-var(--keyboard)-var(--safe-top)-var(--dock-height)-2rem)] min-h-0 flex-1 flex-col pb-[max(0rem,calc(var(--safe-bottom)+0.25rem-var(--keyboard)))] [--reminder-max:calc(100dvh-var(--keyboard)-var(--safe-top)-var(--dock-height)-8rem-var(--safe-bottom))] [--tags-max:calc(100dvh-var(--keyboard)-var(--safe-top)-var(--dock-height)-2rem-max(0rem,calc(var(--safe-bottom)+0.25rem-var(--keyboard))))]">
          <TaskPanelContent
            panel={page}
            task={task}
            statuses={statuses}
            project={project}
            onDone={closePage}
            onLink={onPage}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(var(--safe-bottom)+1rem)]">
          <TaskPanelContent
            panel={page}
            task={task}
            statuses={statuses}
            project={project}
            onDone={closePage}
            onLink={onPage}
          />
        </div>
      ),
    },
    closePage,
  };
}

/**
 * The task's controls, or Catch's formatting bar in their place while a finger types in the
 * task's description or a comment: the keyboard covers the page, and the dock rides above it.
 */
export function TaskDockRow({
  children,
  onKeyDown,
}: {
  children: ReactNode;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}) {
  const editor = touchEditor.use();
  const reduced = useReducedMotion();
  const transition = reduced ? { duration: 0 } : springs.snappy;
  return (
    <div className="relative h-[var(--dock-height)]">
      <AnimatePresence initial={false} mode="popLayout">
        {editor ? (
          <motion.div
            key="format"
            className="absolute inset-0 flex items-center px-2"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={transition}
          >
            <FormattingBar controls={editor} className="flex-1 [&_button]:size-11 [&_svg]:size-5" />
          </motion.div>
        ) : (
          <motion.div
            key="controls"
            role="toolbar"
            aria-label="Task controls"
            onKeyDown={onKeyDown}
            className="absolute inset-0"
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            transition={transition}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
