import { Plus, Search } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { memo, type ReactNode, useCallback, useContext } from 'react';
import { NarrowedBar } from '@/components/BoardSearch/BoardFilters';
import { usePhonePalette } from '@/components/CommandPalette/PhonePalette';
import { DockFace } from '@/components/Drawer/DockFace';
import { useDrawerSlot } from '@/components/Drawer/DrawerHost';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { useBackHandler } from '@/lib/backButton';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { useColumnOptions } from './ColumnOptions';
import { drag, holding, makingWay } from './drag';
import { type Lane, priorityName, targetCategory, workspaceLanes } from './model';
import { DOCK_SPACE, dockButton, FlowTrack, MovePanel, PeekEdge, pageClass } from './PhoneBoard';
import {
  bandsOf,
  board,
  current,
  listTasks,
  update,
  useBoardSettings,
  useCollapsedColumns,
} from './state';
import { TaskCard } from './TaskCard';
import { TaskContentContext } from './taskContent';
import { useTaskSurfaceShown } from './taskTransition';
import { useColumnPager } from './useColumnPager';
import { firstLane } from './WorkspaceDesktopBoard';

/**
 * The cross-project board on a phone: one lane a page, the shown projects' statuses mirrored in
 * the order work moves, with the flow track under the title. Lanes fold as a project board's
 * columns do, shared with the desktop board, and the board opens on its first active lane. A
 * card is moved as on a project board: held and carried to the edge to turn the page, or onto
 * the move drawer for its project's statuses. Search covers every project and opens in the
 * drawer, as a project board's does; capture asks which project, from the dock.
 */
export function WorkspacePhoneBoard({
  title,
  syncIndicator,
  onCreate,
  onCaptureTitle,
  search: searchState,
}: {
  title: ReactNode;
  syncIndicator?: ReactNode;
  onCreate: () => void;
  /** Whether search is open, kept by the boundary across the board's two layouts. */
  search: { open: boolean; onOpen: (open: boolean) => void };
  /** Takes words search found no task for, so capture can ask which project they go to. */
  onCaptureTitle: (title: string) => void;
}) {
  const state = board.use();
  const held = drag.use();
  const fingerDown = holding.use();
  const { project } = current(state);
  const lanes = workspaceLanes(project, state.filter.projectIds);
  const collapsed = useCollapsedColumns(project);
  const { pagerRef, pages, page, pager, turnTo, folding } = useColumnPager(
    lanes,
    collapsed,
    firstLane(lanes),
  );
  const task = useContext(TaskContentContext)?.drawer;
  const raised = useTaskSurfaceShown();
  const dragging = held?.phase === 'dragging';
  const pick = state.selection.length > 0 && !dragging && !fingerDown;
  const { open: searching, onOpen: setSearching } = searchState;
  const closeSearch = useCallback(() => setSearching(false), [setSearching]);
  const { search } = usePhonePalette({ project, onSearchPage: setSearching, onCaptureTitle });
  const columnOptions = useColumnOptions(project);
  const covered = state.openTaskId !== null || searching || columnOptions.page !== null;
  useBackHandler(state.selection.length > 0, () => update({ selection: [] }));

  const dock = (
    <div className="flex items-center gap-2">
      <motion.button
        type="button"
        onClick={() => {
          haptics.toggle();
          setSearching(true);
        }}
        whileTap={{ scale: 0.97 }}
        transition={springs.snappy}
        className="flex h-[var(--dock-height)] min-w-0 flex-1 items-center gap-3 rounded-[var(--dock-radius)] bg-foreground/[0.06] px-4 text-left text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
      >
        <Search aria-hidden className="size-5 shrink-0" />
        <span className="truncate">Search all projects</span>
      </motion.button>
      <motion.button
        type="button"
        aria-label="New task"
        onClick={() => {
          haptics.toggle();
          onCreate();
        }}
        whileTap={{ scale: 0.88 }}
        transition={springs.snappy}
        className={cn(
          dockButton,
          'bg-brand text-brand-foreground shadow-[0_2px_6px_-2px_color-mix(in_oklab,var(--brand)_45%,transparent),inset_0_1px_0_rgb(255_255_255/0.35)]',
        )}
      >
        <Plus className="size-7" strokeWidth={2.25} aria-hidden />
      </motion.button>
    </div>
  );

  useDrawerSlot({
    label: task ? 'Task drawer' : 'Board drawer',
    face: 'workspace-board',
    origin: 'board',
    dock: (
      <AnimatePresence initial={false}>
        <DockFace key={task ? 'task' : 'board'}>{task ? task.dock : dock}</DockFace>
      </AnimatePresence>
    ),
    move: !task && (makingWay(held) || pick) ? <MovePanel pick={pick} /> : null,
    gesturesDisabled: held !== null || fingerDown || (!!task && !task.page),
    page: task ? task.page : searching ? search : columnOptions.page,
    onClosePage: task ? task.closePage : searching ? closeSearch : columnOptions.close,
    raised: !!task || raised,
  });

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 pt-[var(--safe-top)]" inert={covered}>
        <div className="flex h-14 items-center gap-2 pr-3 pl-5">
          {title}
          <span className="flex-1" />
        </div>
        {syncIndicator && (
          <div className="px-5 text-muted-foreground empty:hidden">{syncIndicator}</div>
        )}
        <FlowTrack
          statuses={pages}
          page={page}
          onTurn={turnTo}
          folding={folding}
          onOptions={columnOptions.open}
        />
        <NarrowedBar />
      </header>

      <div className="relative flex min-h-0 flex-1" inert={covered}>
        <div
          ref={pagerRef}
          data-pager=""
          {...pager}
          className="phone-pager flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
        >
          {pages.map((lane) => (
            <div key={lane.id} data-page="" data-origin={lane.id} className={pageClass}>
              <LanePage lane={lane as Lane} />
            </div>
          ))}
        </div>
        <PeekEdge side={-1} shown={page > 0} />
        <PeekEdge side={1} shown={page < pages.length - 1} />
      </div>
    </div>
  );
}

/**
 * A lane's cards from the shown projects, banded by priority. The page itself takes a card
 * carried onto it, sending it to its project's status of the lane's name (or its default in the
 * lane's category). Memoized, as `CardList` is: it reads the board itself, so the drawer's
 * changes need not render its cards.
 */
const LanePage = memo(function LanePage({ lane }: { lane: Lane }) {
  const state = board.use();
  const held = drag.use();
  const { project } = current(state);
  const [settings] = useBoardSettings();
  const target = lane.id;
  const bands = bandsOf(state, listTasks(state, target));
  const over = makingWay(held) && held.target?.kind === 'status';
  const aimed = over && held.target?.kind === 'status' && held.target.statusId === target;
  return (
    <section
      aria-label={lane.name}
      data-drop-status={target}
      data-status-home={[target, ...lane.statusIds].join(' ')}
      className={cn(
        'board-column flex min-h-0 flex-1 flex-col rounded-3xl',
        aimed && held?.origin !== lane.id && 'bg-accent/60',
      )}
    >
      <ScrollArea edges className="flex-1">
        <ScrollAreaViewport data-autoscroll="">
          <div className="px-[var(--gutter)] pt-1" style={{ paddingBottom: DOCK_SPACE }}>
            {bands.map((band) => (
              <section
                key={band.priority ?? 'size'}
                aria-label={band.priority ? priorityName(project, band.priority) : undefined}
              >
                {band.priority !== null && (
                  <div className="zone-header" data-mode={settings.zoneLabels ? 'label' : 'hidden'}>
                    <div className="zone-header-face">
                      <span className="truncate">{priorityName(project, band.priority)}</span>
                    </div>
                  </div>
                )}
                {band.tasks.map((task) => (
                  <div key={task.id} data-slot={task.id} className="relative pb-3">
                    <TaskCard task={task} showStatus={targetCategory(target) !== null} />
                  </div>
                ))}
              </section>
            ))}
            {bands.length === 0 && (
              <p className="px-1 py-10 text-center text-muted-foreground text-sm">
                {state.awaitingTasks ? 'Loading tasks…' : 'Nothing here.'}
              </p>
            )}
          </div>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollArea>
    </section>
  );
});
