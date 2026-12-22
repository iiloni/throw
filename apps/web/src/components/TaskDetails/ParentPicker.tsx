import { isClosedCategory, type Task, taskIdentifier } from '@throw/shared';
import { X } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { PickerField } from '@/components/PickerField/PickerField';
import { PickerOption } from '@/components/TaskRelations/TaskRelations';
import { ScrollBox } from '@/components/ui/scroll-area';
import { useProjects, useStatuses, useTasks } from '@/lib/collections';
import { haptics } from '@/lib/haptics';
import { type IndexedTask, indexTasks, searchTasks } from '@/lib/taskSearch';
import { nestTask, parentCandidates } from '@/lib/tasks';

const SUGGESTIONS = 6;
const RESULTS = 8;

/**
 * The tasks to suggest as a parent without typing: open ones first, work in progress before
 * the backlog, then the newest.
 */
export function parentSuggestions(index: readonly IndexedTask[], limit = SUGGESTIONS) {
  const rank = (row: IndexedTask) =>
    !row.status || isClosedCategory(row.status.category)
      ? 2
      : row.status.category === 'active'
        ? 0
        : 1;
  return [...index]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        b.task.createdAt.localeCompare(a.task.createdAt) ||
        a.task.id.localeCompare(b.task.id),
    )
    .slice(0, limit);
}

/**
 * Moves the task under another of its project: a task becomes a subtask, or a subtask
 * changes parent. Only tasks that can take it are listed (top-level, in its project, out of
 * the trash), laid out as the relation picker is, with the search field at the bottom.
 */
export function ParentPicker({
  task,
  onPicked,
  onClose,
}: {
  task: Task;
  onPicked(): void;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { tasks } = useTasks();
  const { projects } = useProjects();
  const { statuses } = useStatuses();
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const project = projects.find((row) => row.id === task.projectId);
  const key = (project && taskIdentifier(project, task)) ?? 'This task';
  const index = useMemo(() => {
    const allowed = new Set(parentCandidates(task, tasks).map((row) => row.id));
    return indexTasks(tasks, projects, statuses, task.workspaceId).filter((row) =>
      allowed.has(row.task.id),
    );
  }, [tasks, projects, statuses, task]);
  const searching = query.trim() !== '';
  const rows = useMemo(
    () =>
      searching
        ? searchTasks(index, query, { currentProjectId: task.projectId, limit: RESULTS })
        : parentSuggestions(index),
    [searching, index, query, task.projectId],
  );
  const active = rows.some((row) => row.task.id === activeKey)
    ? activeKey
    : (rows[0]?.task.id ?? null);
  const optionId = (taskId: string) => `${ids}-option-${taskId}`;

  function pick(parent: Task) {
    try {
      nestTask(task.id, parent.id);
      haptics.success();
      setError(null);
      onPicked();
    } catch {
      setError('That task can no longer take subtasks.');
    }
  }
  function move(step: 1 | -1) {
    if (rows.length === 0) return;
    const at = rows.findIndex((row) => row.task.id === active);
    const next = rows[(at + step + rows.length) % rows.length]!;
    setActiveKey(next.task.id);
    document.getElementById(optionId(next.task.id))?.scrollIntoView?.({ block: 'nearest' });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-3 pt-2 pb-2">
      <section className="flex min-h-0 flex-1 flex-col gap-1">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h3 className="min-w-0 truncate px-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]">
            {searching ? 'Matching tasks' : project ? `Tasks in ${project.name}` : 'Tasks'}
          </h3>
          {onClose && (
            <IconButton
              label="Close"
              tooltip={false}
              className="-my-1 -mr-1 size-8 shrink-0 text-muted-foreground [&_svg]:size-4"
              onClick={onClose}
            >
              <X />
            </IconButton>
          )}
        </div>
        <ScrollBox
          viewportRef={list}
          viewportProps={{ id: `${ids}-tasks`, role: 'listbox', 'aria-label': 'Parent tasks' }}
          className="max-h-[min(15rem,35dvh)] flex-1 [--scrollbar-inset:0.25rem]"
        >
          <div className="mt-auto flex flex-col gap-0.5">
            {rows.map((row) => (
              <PickerOption
                key={row.task.id}
                id={optionId(row.task.id)}
                row={row}
                query={query}
                linked={undefined}
                otherProject={false}
                active={row.task.id === active}
                taken={false}
                onHover={() => setActiveKey(row.task.id)}
                onPick={() => pick(row.task)}
              />
            ))}
            {rows.length === 0 && (
              <p role="status" className="px-1 py-3 text-muted-foreground text-sm">
                {searching
                  ? `No task that can take it matches “${query.trim()}”.`
                  : 'No other task in this project can take it as a subtask.'}
              </p>
            )}
          </div>
        </ScrollBox>
      </section>
      {error && (
        <p role="alert" className="shrink-0 px-1 text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex shrink-0 flex-col gap-2.5 border-foreground/[0.07] border-t pt-2.5">
        <p className="px-1 text-muted-foreground text-xs">
          {key} becomes a subtask of the task you pick.
        </p>
        <PickerField
          inputRef={input}
          aria-label="Find a parent task"
          listId={`${ids}-tasks`}
          activeId={active ? optionId(active) : undefined}
          placeholder="Search this project by title or key"
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setActiveKey(null);
            setError(null);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              move(event.key === 'ArrowDown' ? 1 : -1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const chosen = rows.find((row) => row.task.id === active);
              if (chosen) pick(chosen.task);
            }
          }}
        />
      </div>
    </div>
  );
}
