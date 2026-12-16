import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronsRightLeft,
  Plus,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { NarrowedBar } from '@/components/BoardSearch/BoardFilters';
import { type PhoneCapture, usePhonePalette } from '@/components/CommandPalette/PhonePalette';
import { DockFace } from '@/components/Drawer/DockFace';
import type { Detent, DrawerPage } from '@/components/Drawer/Drawer';
import { useDrawerSlot } from '@/components/Drawer/DrawerHost';
import { createDrawerLift, type DrawerLift } from '@/components/Drawer/lift';
import { IconButton } from '@/components/IconButton/IconButton';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { useBackHandler } from '@/lib/backButton';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { BoardSettingsContent } from './BoardSettingsPanel';
import { useBacklogPull } from './backlogPull';
import type { PullCue } from './boardPull';
import { CardList } from './CardList';
import { type ColumnChoice, useColumnOptions } from './ColumnOptions';
import { MAX_PEEK, useClosedPull } from './closedPull';
import { drag, holding, makingWay } from './drag';
import { StatusGlyph } from './glyphs';
import type { Status, Task } from './model';
import {
  moveTargets,
  SelectionControls,
  type SelectionTab,
  SelectionTabContent,
  StatusTargets,
  selectedTasks,
  selectionTabs,
  selectionTabTitle,
  sendSelection,
} from './SelectionActions';
import { StatusFilter, zoneStatuses } from './SideZone';
import {
  board,
  countIn,
  createTask,
  current,
  listTasks,
  narrowed,
  selectProject,
  update,
  useCollapsedColumns,
} from './state';
import { TaskCard } from './TaskCard';
import { SelectionContentContext, TaskContentContext } from './taskContent';
import { useTaskSurfaceShown } from './taskTransition';
import { type Folding, phoneColumns, useColumnPager } from './useColumnPager';

/** Clear space at the end of a column, for the collapsed drawer resting over it. */
export const DOCK_SPACE = 'calc(var(--dock-height) + var(--safe-bottom) + 3rem)';
const DAY = 86_400_000;

/**
 * The board on a phone. The columns are the board, one page at a time; the backlog lives in
 * the drawer, whose collapsed header is the dock, and the closed tasks are a history behind
 * the header's closed count. Neither is a column, so moving work in and out of them is its own
 * gesture: pull a card up out of the drawer, or finish it into the done pocket past the last
 * column.
 */
export function PhoneBoard({
  projectMenu,
  syncIndicator,
  initialBacklog = false,
  palette = false,
  onReset,
  onBacklogChange,
  onReturnBoard,
  onCreate,
  onCaptureTitle,
  search,
}: {
  projectMenu?: ReactNode;
  syncIndicator?: ReactNode;
  initialBacklog?: boolean;
  /** Search and quick capture open in the drawer; without it, create adds a card in place. */
  palette?: boolean;
  onReset?: () => void;
  onBacklogChange?: (open: boolean) => void;
  onReturnBoard?: () => void;
  /**
   * Capture through the shell's palette, which asks which project a task belongs to, as the
   * workspace board's does; search still opens in the drawer.
   */
  onCreate?: () => void;
  onCaptureTitle?: (title: string) => void;
  /**
   * Whether search is open, kept by the boundary: the workspace board keeps it open while a
   * project chosen from it swaps this board for its mirrored one, and back.
   */
  search?: { open: boolean; onOpen: (open: boolean) => void };
}) {
  const state = board.use();
  const { project } = current(state);
  const active = project.statuses.filter((status) => status.category === 'active');
  const done =
    project.statuses.find((status) => status.category === 'done' && status.isDefault) ??
    project.statuses.find((status) => status.category === 'done');
  const { isCollapsed, setCollapsed } = useCollapsedColumns(project);
  const { pagerRef, pages, page, pager, turnTo, folding } = useColumnPager(active, {
    isCollapsed,
    setCollapsed,
  });
  const [ownPage, setOwnPage] = useState<BoardPage | null>(null);
  const drawerPage: BoardPage | null = search?.open ? 'search' : ownPage;
  const onSearchOpen = search?.onOpen;
  const setDrawerPage = useCallback(
    (next: BoardPage | null) => {
      onSearchOpen?.(next === 'search');
      setOwnPage(onSearchOpen && next === 'search' ? null : next);
    },
    [onSearchOpen],
  );
  const closePage = useCallback(() => setDrawerPage(null), [setDrawerPage]);
  const columnOptions = useColumnOptions(project);
  const phonePalette = usePhonePalette({
    project,
    onSearchPage: (open) => setDrawerPage(open ? 'search' : null),
    onCaptureTitle,
  });
  const capture = phonePalette.capture;
  // A page, the capture card or an open task covers the board; the drawer above it is theirs
  // (ADR 0009).
  const covered =
    drawerPage !== null ||
    columnOptions.page !== null ||
    capture.card !== null ||
    state.openTaskId !== null;
  // Back lets go of selected cards before it closes anything else.
  useBackHandler(state.selection.length > 0, () => update({ selection: [] }));
  // A swipe up from the columns raises the backlog, as a pull on the dock does.
  const columnsRef = useRef<HTMLDivElement>(null);
  const [lift] = useState(createDrawerLift);
  useBacklogPull(columnsRef, lift, !covered);
  // Pulled on past the last column, the board runs on into its closed tasks.
  const closedPull = useClosedPull(columnsRef, pagerRef, {
    enabled: !covered && page === pages.length - 1,
    onOpen: () => setDrawerPage('closed'),
  });
  const reduced = useReducedMotion() ?? false;
  // The columns give a little to the pull, as an overscroll would; reduced motion keeps them still.
  const pagerX = useTransform(closedPull.travel, (at) => (reduced ? 0 : at * -0.5));

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 pt-[var(--safe-top)]" inert={covered}>
        <div className="flex h-14 items-center gap-2 pr-3 pl-5">
          {projectMenu ?? (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="Switch project"
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="truncate font-display font-extrabold text-[1.75rem] leading-tight tracking-[-0.03em]">
                    {project.name}
                  </span>
                  <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="start"
                  sideOffset={8}
                  className="shell-menu glass-thick z-50 w-64 rounded-3xl p-2"
                >
                  {state.boards.map(({ project: item }) => (
                    <DropdownMenu.Item
                      key={item.id}
                      onSelect={() => {
                        selectProject(item.id);
                        turnTo(0, 'instant');
                      }}
                      className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-3 text-sm outline-none data-[highlighted]:bg-accent"
                    >
                      <ProjectIcon name={item.icon} className="size-4 shrink-0" />
                      {item.name}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}
          <span className="flex-1" />
          <ClosedCount onOpen={() => setDrawerPage('closed')} />
          {onReset && (
            <IconButton
              label="Board settings"
              className="size-10"
              onClick={() => setDrawerPage('settings')}
            >
              <SlidersHorizontal />
            </IconButton>
          )}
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

      <div ref={columnsRef} className="relative flex min-h-0 flex-1" inert={covered}>
        <motion.div
          ref={pagerRef}
          data-pager=""
          {...pager}
          style={{ x: pagerX }}
          className="phone-pager flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
        >
          {pages.map((status) => (
            <div key={status.id} data-page="" data-origin="active" className={pageClass}>
              <CardList
                listId={`status:${status.id}`}
                endSpace={DOCK_SPACE}
                tight
                className="flex-1"
              />
            </div>
          ))}
        </motion.div>
        <PeekEdge side={-1} shown={page > 0} />
        <PeekEdge side={1} shown={page < pages.length - 1} />
        {done && <DonePocket status={done} shown={page === pages.length - 1} />}
        <ClosedPeek cue={closedPull} />
      </div>

      <BoardDrawer
        page={drawerPage}
        onClosePage={closePage}
        columnPage={columnOptions.page}
        onCloseColumnPage={columnOptions.close}
        onReset={onReset}
        initialOpen={initialBacklog}
        searchPage={phonePalette.search}
        capture={capture}
        onSearch={palette ? () => setDrawerPage('search') : undefined}
        onChange={onBacklogChange}
        lift={lift}
        onCreate={(inBacklog) => {
          if (onCreate) return onCreate();
          // Capture lands where a new card would: the backlog while it is open, else this column.
          if (palette) return capture.open(inBacklog ? undefined : pages[page]?.id);
          onReturnBoard?.();
          createTask(inBacklog ? undefined : pages[page]?.id);
        }}
      />
    </div>
  );
}

export { type Folding, phoneColumns };

export const pageClass = 'flex w-full shrink-0 snap-center flex-col px-[var(--page-inset)]';

/**
 * The current column by name, and the active columns as one track in the order work moves
 * through them: the ones behind are filled in, so the header says how far along the board
 * the page is, and each carries its column's count. On a board whose columns fold, the current
 * one folds from the end of its name's row, and a folded one is a short handle on the track
 * that the pager skips; tapping the handle opens the column and turns to it.
 */
export function FlowTrack({
  statuses,
  page,
  onTurn,
  folding,
  onOptions,
}: {
  /** The pages, in order. */
  statuses: Status[];
  page: number;
  onTurn: (index: number) => void;
  folding?: Folding;
  /** Opens the current column's options, from its name. */
  onOptions?: (column: ColumnChoice) => void;
}) {
  const state = board.use();
  const holding = makingWay(drag.use());
  const reduced = useReducedMotion();
  const navRef = useRef<HTMLElement>(null);
  const status = statuses[page];
  const track = folding?.statuses ?? statuses;
  const at = track.findIndex(({ id }) => id === status?.id);
  // Which way the name slides: the way the board turned.
  const [last, setLast] = useState(page);
  const [direction, setDirection] = useState(1);
  if (page !== last) {
    setDirection(Math.sign(page - last));
    setLast(page);
  }
  // Folding the current column from its name takes focus to the handle it became.
  const [focusing, setFocusing] = useState<string | null>(null);
  useEffect(() => {
    if (!focusing) return;
    navRef.current?.querySelector<HTMLElement>(`[data-column-id="${focusing}"]`)?.focus();
    setFocusing(null);
  }, [focusing]);
  if (!status) return null;
  return (
    <div className="px-5 pb-2">
      <div className="flex h-9 items-center gap-2 overflow-hidden">
        <AnimatePresence mode="popLayout" initial={false} custom={direction}>
          <motion.div
            key={status.id}
            data-column-color={status.color ?? undefined}
            className="flex min-w-0 items-center gap-1"
            custom={direction}
            variants={{
              enter: (side: number) => ({ opacity: 0, x: side * 28 }),
              exit: (side: number) => ({ opacity: 0, x: side * -28 }),
            }}
            initial="enter"
            animate={{ opacity: 1, x: 0 }}
            exit="exit"
            transition={springs.snappy}
          >
            <h2 className="flex min-w-0">
              <ColumnName
                status={status}
                onOptions={
                  onOptions && !holding
                    ? () => onOptions({ id: status.id, name: status.name })
                    : undefined
                }
              />
            </h2>
          </motion.div>
        </AnimatePresence>
        <span className="flex-1" />
        {folding && (
          <AnimatePresence initial={false}>
            {statuses.length > 1 && !holding && (
              <motion.span
                key="fold"
                className="flex shrink-0"
                initial={{ opacity: 0, scale: 0.6 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.6 }}
                transition={reduced ? { duration: 0 } : springs.snappy}
              >
                <IconButton
                  label={`Collapse ${status.name} column`}
                  aria-expanded
                  tooltip={false}
                  className="size-9 text-muted-foreground active:bg-foreground/[0.06]"
                  onClick={() => {
                    setFocusing(status.id);
                    folding.onCollapse(status.id);
                  }}
                >
                  <ChevronsRightLeft />
                </IconButton>
              </motion.span>
            )}
          </AnimatePresence>
        )}
      </div>
      <nav ref={navRef} aria-label="Columns" className="flex gap-1">
        {track.map((item, order) => {
          const index = statuses.findIndex(({ id }) => id === item.id);
          const folded = index === -1;
          const count = countIn(state, item.id);
          const tasks = `${count} ${count === 1 ? 'task' : 'tasks'}`;
          return (
            <motion.button
              key={item.id}
              type="button"
              aria-label={
                folded ? `Expand ${item.name} column, ${tasks}` : `${item.name}, ${tasks}`
              }
              aria-expanded={folding ? !folded : undefined}
              data-column-id={item.id}
              data-folded={folded ? '' : undefined}
              data-column-color={item.color ?? undefined}
              aria-current={index === page ? 'page' : undefined}
              onClick={() => (folded ? folding?.onExpand(item.id) : onTurn(index))}
              // A folded column is a short handle, kept mounted so it grows back into its segment.
              initial={false}
              animate={{
                flexGrow: folded ? 0 : 1,
                marginLeft: folded ? 4 : 0,
                marginRight: folded ? 4 : 0,
              }}
              transition={reduced ? { duration: 0 } : folded ? curves.fold : springs.smooth}
              className={cn(
                'relative flex h-6 min-w-11 basis-11 items-center rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60',
                // The handle takes a finger's width around it.
                folded && 'z-10 before:absolute before:-inset-x-1.5 before:-inset-y-2',
              )}
            >
              <span
                className={cn(
                  'relative h-1.5 w-full overflow-hidden rounded-full transition-colors duration-300',
                  folded ? 'bg-foreground/25' : 'bg-foreground/10',
                )}
              >
                <span
                  className={cn(
                    'absolute inset-0 rounded-full bg-[color:var(--column-accent,color-mix(in_oklab,var(--foreground)_25%,transparent))] transition-opacity duration-300',
                    order < at ? 'opacity-100' : 'opacity-0',
                  )}
                />
                {index === page && (
                  <motion.span
                    layoutId="phone-flow"
                    data-column-stripe={item.color ? '' : undefined}
                    className="absolute inset-0 rounded-full bg-[color:var(--column-accent,var(--foreground))]"
                    transition={springs.snappy}
                  />
                )}
              </span>
              <FlowCount count={count} current={index === page} />
            </motion.button>
          );
        })}
      </nav>
    </div>
  );
}

/** The current column's name, which opens its options where it has them. */
function ColumnName({ status, onOptions }: { status: Status; onOptions?: () => void }) {
  const content = (
    <>
      {status.color && (
        <StatusGlyph
          category={status.category}
          className="size-4 shrink-0 self-center text-[color:var(--column-accent)]"
        />
      )}
      <span className="truncate font-bold font-display text-xl text-[color:var(--column-label,currentColor)] tracking-[-0.01em]">
        {status.name}
      </span>
    </>
  );
  if (!onOptions) return <span className="flex min-w-0 items-baseline gap-2">{content}</span>;
  return (
    <button
      type="button"
      aria-label={`${status.name} column options`}
      aria-haspopup="dialog"
      onClick={() => {
        haptics.toggle();
        onOptions();
      }}
      className="-mx-1.5 flex min-h-9 min-w-0 items-baseline gap-2 rounded-xl px-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60 active:bg-foreground/[0.06]"
    >
      {content}
      <ChevronDown aria-hidden className="size-4 shrink-0 self-center text-muted-foreground" />
    </button>
  );
}

/**
 * A column's count, a bead on its segment of the track: filled in the column's colour on the
 * current one. It bumps when the count changes, as the closed count does, but not as it mounts.
 */
function FlowCount({ count, current }: { count: number; current: boolean }) {
  const reduced = useReducedMotion();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 flex items-center justify-center"
    >
      <motion.span
        key={count}
        initial={mounted.current && !reduced ? { scale: 1.35 } : false}
        animate={{ scale: 1 }}
        transition={springs.snappy}
        className={cn(
          'flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-semibold text-[0.6875rem] tabular-nums leading-none shadow-[0_0_0_2px_var(--background)] transition-colors duration-300',
          current
            ? 'bg-[color:var(--column-accent,var(--foreground))] text-background'
            : 'bg-background text-muted-foreground ring-1 ring-foreground/15 ring-inset',
          count === 0 && !current && 'text-muted-foreground/60',
        )}
      >
        {count > 99 ? '99+' : count}
      </motion.span>
    </span>
  );
}

/**
 * Everything closed, counted as the desktop Closed rail counts it (filters and subtasks as
 * cards included), and the way into it. A card sent to a closed status flies into it, and
 * the count bumps as it arrives.
 */
function ClosedCount({ onOpen }: { onOpen: () => void }) {
  const { closedStatuses, count } = useClosedCount();
  return (
    <button
      type="button"
      data-closed-trigger=""
      data-status-home={closedStatuses.map(({ id }) => id).join(' ')}
      aria-label={`${count} closed. Show closed tasks`}
      onClick={onOpen}
      className="flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-foreground/[0.06] pr-3.5 pl-3 font-semibold text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60"
    >
      <CheckCheck aria-hidden className="size-4 text-brand-link" strokeWidth={2.5} />
      <motion.span
        key={count}
        className="tabular-nums"
        initial={{ scale: 1.6, color: 'var(--brand-link)' }}
        animate={{ scale: 1, color: 'var(--foreground)' }}
        transition={springs.snappy}
      >
        {count}
      </motion.span>
    </button>
  );
}

function useClosedCount() {
  const state = board.use();
  const closedStatuses = zoneStatuses('closed', current(state).project.statuses);
  const count = closedStatuses.reduce((sum, status) => sum + countIn(state, status.id), 0);
  return { closedStatuses, count };
}

/**
 * The cue of a pull past the last column (`closedPull.ts`): the closed count as a pill that
 * peeks in at the screen's edge with the finger, where the done pocket stands for a held card,
 * and fills in brand once letting go would open the closed tasks. With reduced motion it does
 * not slide but fades in where it stands.
 */
function ClosedPeek({ cue }: { cue: PullCue }) {
  const reduced = useReducedMotion() ?? false;
  const { count } = useClosedCount();
  const armed = cue.armed.use();
  const x = useTransform(cue.travel, (at) => (reduced ? -MAX_PEEK : -at));
  const opacity = useTransform(cue.travel, reduced ? [12, 40] : [0, 8], [0, 1]);
  return (
    <motion.div
      aria-hidden
      data-closed-peek=""
      data-armed={armed ? '' : undefined}
      style={{ x, opacity, width: MAX_PEEK, right: -MAX_PEEK }}
      className={cn(
        'pointer-events-none absolute top-1/2 z-10 -mt-7 flex h-14 items-center gap-1.5 rounded-l-full pl-4 font-semibold text-sm transition-colors',
        armed ? 'bg-brand text-brand-foreground' : 'bg-foreground/[0.07] text-foreground',
      )}
    >
      <motion.span
        className="flex"
        animate={{ scale: armed ? 1.2 : 1 }}
        transition={reduced ? { duration: 0 } : springs.snappy}
      >
        <CheckCheck
          aria-hidden
          className={cn('size-4', !armed && 'text-brand-link')}
          strokeWidth={2.5}
        />
      </motion.span>
      <span className="tabular-nums">{count}</span>
    </motion.div>
  );
}

/**
 * While a card is held, a page beside the current one peeks in at the screen's edge as a
 * bare surface, without its cards: a target that turns the board, kept quiet. It leans
 * further in while the card waits there. The surface lies over the pager rather than being
 * the page itself, so the pages keep their width and scroll position under a finger, which
 * Chrome on Android does not re-snap.
 */
export function PeekEdge({ side, shown }: { side: -1 | 1; shown: boolean }) {
  const held = drag.use();
  const visible = makingWay(held) && shown;
  const waiting = visible && held.page === side;
  return (
    <motion.div
      aria-hidden
      className={cn(
        'pointer-events-none absolute top-1 bottom-[calc(var(--safe-bottom)+4.5rem)] z-10 w-10 rounded-3xl transition-colors',
        side < 0 ? '-left-[1.625rem]' : '-right-[1.625rem]',
        waiting ? 'bg-brand/25' : 'bg-foreground/[0.07]',
      )}
      initial={false}
      animate={{ x: visible ? (waiting ? -side * 8 : 0) : side * 24, opacity: visible ? 1 : 0 }}
      transition={springs.snappy}
    />
  );
}

/**
 * Past the last column there is no page, but a pocket: dropping a card there finishes it.
 * It is a status target for the drag engine, and only one while a card is held, so the
 * landing copy flies on to the closed count instead.
 */
function DonePocket({ status, shown }: { status: Status; shown: boolean }) {
  const held = drag.use();
  const visible = makingWay(held) && shown;
  const over = visible && held.target?.kind === 'status' && held.target.statusId === status.id;
  return (
    <motion.div
      aria-hidden
      data-drop-status={visible ? status.id : undefined}
      className={cn(
        '-right-10 absolute top-1 bottom-[calc(var(--safe-bottom)+4.5rem)] z-10 flex w-[4.5rem] flex-col items-center justify-center gap-2 rounded-l-3xl pr-10 transition-colors',
        visible ? 'pointer-events-auto' : 'pointer-events-none',
        over ? 'bg-brand text-brand-foreground' : 'bg-brand/20 text-brand-link',
      )}
      initial={false}
      animate={{ x: visible ? (over ? -16 : 0) : 48, opacity: visible ? 1 : 0 }}
      transition={springs.snappy}
    >
      <motion.span animate={{ scale: over ? 1.25 : 1 }} transition={springs.snappy}>
        <Check aria-hidden className="size-5" strokeWidth={3} />
      </motion.span>
      <span className="font-bold text-[0.6875rem] uppercase tracking-[0.1em] [writing-mode:vertical-rl]">
        {status.name}
      </span>
    </motion.div>
  );
}

type BoardPage = 'closed' | 'settings' | 'search';

export const dockButton =
  'relative flex size-[var(--dock-height)] shrink-0 items-center justify-center rounded-[var(--dock-radius)] outline-none focus-visible:ring-2 focus-visible:ring-ring/70';

/**
 * The backlog in the shell's drawer (ADR 0009). Collapsed, its header is the dock: the backlog's
 * handle beside search and the create button. Half open, it is a supply to take work from,
 * with the board still above: a card carried off sinks it out of the way so the whole screen
 * is board to place it on. Full, it is the backlog to groom, and its cards are reordered in
 * place. The closed tasks and board settings open in it as pages. It draws nothing here: it
 * hands the drawer what to show.
 */
function BoardDrawer({
  page,
  onClosePage,
  columnPage,
  onCloseColumnPage,
  onReset,
  onCreate,
  initialOpen,
  searchPage,
  capture,
  onSearch,
  onChange,
  lift,
}: {
  page: BoardPage | null;
  onClosePage: () => void;
  /** A column's options, opened from its name on the flow track. */
  columnPage: DrawerPage | null;
  onCloseColumnPage: () => void;
  onReset?: () => void;
  onCreate: (inBacklog: boolean) => void;
  initialOpen: boolean;
  searchPage: DrawerPage;
  capture: PhoneCapture;
  onSearch?: () => void;
  onChange?: (open: boolean) => void;
  /** A swipe up from the board, raising the backlog (`backlogPull.ts`). */
  lift: DrawerLift;
}) {
  const state = board.use();
  const held = drag.use();
  const fingerDown = holding.use();
  const { project } = current(state);
  const statuses = zoneStatuses('backlog', project.statuses);
  const count = listTasks({ ...state, backlogFilter: null }, 'backlog').length;
  const [detent, setDetent] = useState<Detent>(initialOpen ? 'half' : 'closed');
  const dragging = held?.phase === 'dragging';
  // Selecting by holding a card must not open the grid under the finger that is still down.
  const pick = state.selection.length > 0 && !dragging && !fingerDown;
  // While a task is open, the collapsed drawer is its dock; the backlog waits at its height.
  const task = useContext(TaskContentContext)?.drawer;
  // A closing task shrinks beneath the drawer, as an opening one grows beneath it.
  const raised = useTaskSurfaceShown();

  // The URL remembers whether the backlog is open. Writing it renders the whole route again,
  // which on a phone took the frames the drawer needed to start sliding, so it waits until the
  // drawer is at rest, and while a task is open, whose own address it would replace.
  const unsaved = useRef<boolean | null>(null);
  function goTo(next: Detent) {
    setDetent(next);
    if (onChange) unsaved.current = next !== 'closed';
  }
  function saveDetent() {
    const open = unsaved.current;
    if (open === null || task) return;
    unsaved.current = null;
    onChange?.(open);
  }

  const capturing = capture.card !== null;
  const backlogFace = (
    <div className="flex items-center gap-2">
      <button
        type="button"
        aria-expanded={detent !== 'closed'}
        aria-keyshortcuts="ArrowUp ArrowDown"
        onKeyDown={(event) => {
          const order: Detent[] = ['closed', 'half', 'full'];
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          goTo(
            order[
              Math.max(0, Math.min(2, order.indexOf(detent) + (event.key === 'ArrowUp' ? 1 : -1)))
            ]!,
          );
        }}
        data-status-home={statuses.map(({ id }) => id).join(' ')}
        onClick={() => {
          haptics.toggle();
          goTo(detent === 'closed' ? 'half' : 'closed');
        }}
        className={cn(
          'flex h-[var(--dock-height)] min-w-0 flex-1 items-center gap-3 rounded-[var(--dock-radius)] px-4 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/70',
          detent === 'closed' && 'bg-foreground/[0.06]',
        )}
      >
        <CardStack count={count} />
        <span className="font-bold font-display text-lg tracking-[-0.01em]">Backlog</span>
        <span className="text-muted-foreground text-sm tabular-nums">{count}</span>
      </button>
      {onSearch && (
        <motion.button
          type="button"
          aria-label="Search"
          onClick={() => {
            haptics.toggle();
            onSearch();
          }}
          whileTap={{ scale: 0.88 }}
          transition={springs.snappy}
          className={cn(dockButton, 'bg-foreground/[0.06] text-foreground')}
        >
          <Search className="size-6" aria-hidden />
          {/* The board is narrowed by filters or sorted by size: its chips are above. */}
          {narrowed(state) && (
            <span aria-hidden className="absolute top-3 right-3 size-1.5 rounded-full bg-brand" />
          )}
        </motion.button>
      )}
    </div>
  );
  // While a new task is written above the dock, the dock holds its controls and the create
  // button turns into its close, as Catch's compose button does.
  const dock = (
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <AnimatePresence initial={false}>
          <DockFace key={capturing ? 'capture' : 'backlog'}>
            {capturing ? capture.controls : backlogFace}
          </DockFace>
        </AnimatePresence>
      </div>
      <motion.button
        type="button"
        aria-label={
          capturing
            ? 'Close new task'
            : detent === 'closed'
              ? 'New task'
              : 'New task in the backlog'
        }
        onClick={() => {
          haptics.toggle();
          if (capturing) capture.close();
          else onCreate(detent !== 'closed');
        }}
        whileTap={{ scale: 0.88 }}
        transition={springs.snappy}
        className={cn(
          dockButton,
          'transition-[background-color,color,box-shadow] duration-300',
          capturing
            ? 'bg-foreground/[0.06] text-foreground'
            : 'bg-brand text-brand-foreground shadow-[0_2px_6px_-2px_color-mix(in_oklab,var(--brand)_45%,transparent),inset_0_1px_0_rgb(255_255_255/0.35)]',
        )}
      >
        <motion.span
          className="flex"
          animate={{ rotate: capturing ? 45 : 0 }}
          transition={springs.bouncy}
        >
          <Plus className="size-7" strokeWidth={2.25} aria-hidden />
        </motion.span>
      </motion.button>
    </div>
  );

  const pages: Record<BoardPage, DrawerPage> = {
    search: searchPage,
    // Opens at half height as the backlog does, a glance at what was finished; pulled up, the history.
    closed: {
      key: 'closed',
      title: 'Closed',
      origin: 'closed',
      half: true,
      content: <ClosedTasks />,
    },
    settings: {
      key: 'settings',
      title: 'Board settings',
      content: (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-[calc(var(--safe-bottom)+1.5rem)]">
          <BoardSettingsContent onReset={onReset} />
        </div>
      ),
    },
  };

  useDrawerSlot({
    label: task ? 'Task drawer' : 'Backlog',
    face: 'project-board',
    origin: 'backlog',
    dock: (
      <AnimatePresence initial={false}>
        <DockFace key={task ? 'task' : 'board'}>{task ? task.dock : dock}</DockFace>
      </AnimatePresence>
    ),
    detent: task || capturing ? 'closed' : detent,
    detents: task || capturing ? ['closed'] : undefined,
    onDetent: goTo,
    move: !task && !capturing && (makingWay(held) || pick) ? <MovePanel pick={pick} /> : null,
    // Cards chosen from the open backlog or closed tasks leave that list in view to choose more.
    floatMove: pick,
    // An open task's drawer moves only while one of its panels is open.
    gesturesDisabled:
      held !== null || fingerDown || (!!task && !task.page) || (capturing && !capture.page),
    page: task ? task.page : capturing ? capture.page : page ? pages[page] : columnPage,
    onClosePage: task
      ? task.closePage
      : capturing
        ? capture.closePage
        : page
          ? onClosePage
          : onCloseColumnPage,
    card: task ? null : capture.card,
    raised: !!task || raised,
    onSettle: saveDetent,
    lift: task || capturing ? null : lift,
    children: (
      <div
        className="flex min-h-0 flex-1 flex-col"
        inert={!!task || capturing || (detent === 'closed' && !held)}
      >
        <StatusFilter zone="backlog" className="px-4 pt-1" />
        <CardList
          listId="backlog"
          showStatus={state.backlogFilter === null}
          endSpace="calc(var(--drawer-hidden) + var(--safe-bottom) + 1rem)"
          className="flex-1"
        />
      </div>
    ),
  });
  return null;
}

/** The backlog's handle shows a stack of cards, as deep as the backlog, up to three. */
function CardStack({ count }: { count: number }) {
  const depth = Math.min(3, count);
  return (
    <span aria-hidden className="relative h-6 w-7 shrink-0">
      {Array.from({ length: Math.max(depth, 1) }, (_, index) => (
        <motion.span
          // biome-ignore lint/suspicious/noArrayIndexKey: the stack's layers are positions, not items.
          key={index}
          className={cn(
            'absolute inset-y-0 w-5 rounded-[5px] border border-border bg-card shadow-sm',
            depth === 0 && 'border-dashed bg-transparent shadow-none',
          )}
          initial={false}
          animate={{ x: index * 4, rotate: (index - 1) * 6, y: index === 2 ? -1 : 0 }}
          transition={springs.snappy}
        />
      ))}
    </span>
  );
}

/**
 * Where a held card is sent anywhere, wherever it came from: the drawer's header, which opens
 * into a grid of every status when the card is brought onto it and closes when it leaves.
 * With cards selected it holds the selection's controls, as an open task's dock does: Status
 * opens the grid, where tapping a status moves them (ADR 0009), and the others their pickers.
 */
export function MovePanel({ pick: picking }: { pick: boolean }) {
  const present = useIsPresent();
  const reduced = !!useReducedMotion();
  const live = { state: board.use(), held: drag.use(), pick: picking };
  // Leaving, it keeps showing what it showed: a sent or cleared selection would otherwise
  // count none selected, and a dropped card's grid would close, while it fades.
  const kept = useRef(live);
  if (present) kept.current = live;
  const { state, held, pick } = kept.current;
  const content = useContext(SelectionContentContext);
  const { project, tasks } = current(state);
  const [chosen, setChosen] = useState<SelectionTab | null>(null);
  const selected = selectedTasks(state);
  const moving = held?.ids ?? state.selection;
  const statuses = moveTargets(
    project,
    tasks.filter((task) => moving.includes(task.id)),
  );
  const tabs = selectionTabs(project, selected, content);
  if (chosen && !tabs.includes(chosen)) setChosen(null);
  // A selection opens on its controls alone, as an open task's dock does, until one is tapped;
  // a tab the selection no longer allows, such as tags once it spans projects, closes and stays
  // closed when the selection narrows again. Without
  // the boundary's controls (the prototype) the move grid is all there is, so it stays open.
  const tab: SelectionTab | null = !pick
    ? 'status'
    : !content
      ? 'status'
      : chosen && tabs.includes(chosen)
        ? chosen
        : null;
  const open = pick || (held?.phase === 'dragging' && held.over);
  const view = open ? tab : 'hint';
  return (
    <div
      // The drawer springs to a new view and follows a view's own height changes (Drawer).
      data-move-view={pick ? (tab ?? 'controls') : undefined}
      className="relative"
    >
      {/* Holding a selected card trades the selection's controls for the hint, and back. */}
      <AnimatePresence initial={false} mode="popLayout">
        <MoveView
          key={pick ? 'selection' : 'held'}
          name={pick ? 'selection' : 'held'}
          reduced={reduced}
        >
          {pick && (
            <div className="flex h-11 items-center pr-0.5 pl-2">
              <span className="flex-1 font-medium text-sm tabular-nums">
                {state.selection.length} selected
              </span>
              <IconButton label="Clear selection" onClick={() => update({ selection: [] })}>
                <X />
              </IconButton>
            </div>
          )}
          {pick && content && (
            <div
              role="toolbar"
              aria-label="Selected tasks"
              className="-mx-1 h-[var(--dock-height)]"
            >
              <SelectionControls
                tabs={tabs}
                onOpen={(next) => setChosen(next === tab ? null : next)}
                controlProps={(name) => ({ 'aria-expanded': name === tab })}
                tooltips={false}
              />
            </div>
          )}
          {/* One view fades across another on the drawer's own spring, as its pages do, while
              the drawer moves to the new view's height. */}
          <div className="relative">
            <AnimatePresence initial={false} mode="popLayout">
              {view && (
                <MoveView key={view} name={view} reduced={reduced}>
                  {view === 'hint' ? (
                    <p className="flex h-10 items-center justify-center font-medium text-muted-foreground text-xs">
                      Move to a status
                    </p>
                  ) : view === 'status' ? (
                    <div className={cn(pick && content && 'pt-1.5')}>
                      <StatusTargets
                        statuses={statuses}
                        onPick={pick ? (statusId) => sendSelection(statusId) : undefined}
                      />
                    </div>
                  ) : (
                    <section
                      aria-label={selectionTabTitle[view]}
                      className={cn(
                        '-mx-2 mt-1.5 [--tags-max:min(24rem,48dvh)]',
                        view === 'tags'
                          ? 'flex max-h-[min(24rem,48dvh)] flex-col overflow-hidden'
                          : 'max-h-[min(24rem,48dvh)] overflow-y-auto overscroll-contain',
                      )}
                    >
                      <SelectionTabContent
                        tab={view}
                        state={state}
                        onDone={() => setChosen(null)}
                      />
                    </section>
                  )}
                </MoveView>
              )}
            </AnimatePresence>
          </div>
        </MoveView>
      </AnimatePresence>
    </div>
  );
}

/**
 * One of the move target's views. A leaving one lifts out of the flow, so the drawer measures
 * only the view arriving, and is inert: a quick second tap goes to what replaced it, and a
 * held card neither drops on its tiles nor lands in them.
 */
function MoveView({
  ref,
  name,
  reduced,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  name: string;
  reduced: boolean;
  children: ReactNode;
}) {
  const present = useIsPresent();
  return (
    <motion.div
      ref={ref}
      data-move-panel={name}
      aria-hidden={!present || undefined}
      inert={!present}
      className={cn(!present && 'pointer-events-none')}
      // With reduced motion it arrives whole, not a frame later than the view it replaces.
      initial={reduced ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      // Gone quickly, as the drawer's pages leave, so the two never read as one muddle.
      exit={{
        opacity: 0,
        transition: reduced ? { duration: 0 } : { duration: 0.16, ease: 'easeIn' },
      }}
      transition={reduced ? { duration: 0 } : springs.smooth}
    >
      {children}
    </motion.div>
  );
}

/** Closed tasks by when they were closed, newest first. */
function closedByDay(tasks: Task[]) {
  const today = new Date().setHours(0, 0, 0, 0);
  const label = (at: number) =>
    at >= today
      ? 'Today'
      : at >= today - DAY
        ? 'Yesterday'
        : at >= today - 6 * DAY
          ? 'This week'
          : 'Earlier';
  const groups: { label: string; tasks: Task[] }[] = [];
  for (const task of tasks) {
    const name = label(task.closedAt ?? 0);
    const last = groups.at(-1);
    if (last?.label === name) last.tasks.push(task);
    else groups.push({ label: name, tasks: [task] });
  }
  return groups;
}

/**
 * Everything closed, as a history rather than a column: grouped by day, filtered to done or
 * cancelled. A card held here reopens through the move drawer.
 */
function ClosedTasks() {
  const state = board.use();
  const groups = closedByDay(listTasks(state, 'closed'));
  return (
    <>
      <StatusFilter zone="closed" />
      <ScrollArea edges className="flex-1">
        <ScrollAreaViewport data-autoscroll="">
          <section
            aria-label="Closed tasks"
            // At half height the drawer's lower part is off screen; the list's end stays reachable.
            className="px-3.5 pb-[calc(var(--drawer-hidden)+var(--safe-bottom)+1.5rem)]"
          >
            {groups.map((group) => (
              <section key={group.label}>
                <h3 className="px-1.5 pt-3 pb-2 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]">
                  {group.label}
                </h3>
                <div className="space-y-3">
                  {group.tasks.map((task) => (
                    <TaskCard key={task.id} task={task} showStatus={state.closedFilter === null} />
                  ))}
                </div>
              </section>
            ))}
            {groups.length === 0 && (
              <p className="py-10 text-center text-muted-foreground text-sm">
                {state.awaitingTasks ? 'Loading tasks…' : 'Nothing closed.'}
              </p>
            )}
          </section>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollArea>
    </>
  );
}
