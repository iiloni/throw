import { Search, SlidersHorizontal, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion, type Variants } from 'motion/react';
import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { activityColumn, activitySidebarOpen } from '@/components/Activity/sidebarState';
import { ShellContext } from '@/components/AppShell/shell';
import { bestMatch, chosenFilters } from '@/components/Board/filter';
import { identifier, isClosed, statusById } from '@/components/Board/model';
import {
  board,
  clearFilters,
  closeSearch,
  createTask as createBoardTask,
  current,
  narrowed,
  setFilter,
  update,
  visibleIds,
} from '@/components/Board/state';
import { Hint } from '@/components/Hint/Hint';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { createStore } from '@/lib/store';
import { createTask } from '@/lib/tasks';
import { cn } from '@/lib/utils';
import { ActiveFilters, BoardFilters, hasChips, SidebarFilters } from './BoardFilters';
import { FilterCard, keepFocus } from './FilterCard';

/** Room the open bar takes at the foot of the board, so a column's last card can scroll clear. */
export const SEARCH_SPACE = 'var(--board-search-space, 0.25rem)';

/**
 * The board's width (the window less the navigation rail) from which search docks as a sidebar
 * beside the backlog instead of floating over the columns: room for the sidebar, the backlog
 * and a few columns.
 */
export const SEARCH_SIDEBAR_MIN = 1320;

/**
 * Search and the Activity sidebar take turns in one column beside the rail (THR-280), so search
 * docks by the board's frame with Activity's column counted in: it stays docked (and mounted,
 * so it can fade in where Activity stood) while Activity is open, and in the renders before
 * Activity has made way for it.
 */
export function searchDocks(frameWidth: number) {
  return frameWidth + activityColumn.get() >= SEARCH_SIDEBAR_MIN;
}

/** The board's frame as it will rest once search has taken Activity's column, while searching. */
export function dockedFrameWidth(frameWidth: number, searching: boolean) {
  return searching ? frameWidth + activityColumn.get() : frameWidth;
}
export const SIDEBAR_WIDTH = 376;

/** Whether the docked desktop search sidebar is open beside the navigation rail. */
export const searchSidebarOpen = createStore(false);

/**
 * Whatever had focus when search opened gets it back when it closes, or the board does.
 * Returns the dismissal, which closes search and clears what it chose.
 */
function useDismiss(root: RefObject<HTMLElement | null>, searching: boolean) {
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!searching) return;
    const active = document.activeElement;
    opener.current = active && !root.current?.contains(active) ? active : null;
  }, [searching, root]);
  return function dismiss() {
    closeSearch();
    const back = opener.current;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    else document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
  };
}

/**
 * The filter card's open state. The workspace board changes layout as its projects are chosen
 * (`alignedBoard`), which mounts the search afresh, so the card keeps it outside.
 */
const filterCardOpen = createStore(false);

/**
 * The filter card's open state, as Catch's: it closes with the search, and when the board is
 * used, by a press anywhere outside the search.
 */
function useFilterCard(root: RefObject<HTMLElement | null>, searching: boolean) {
  const open = filterCardOpen.use();
  const setOpen = filterCardOpen.set;
  useEffect(() => {
    if (!searching) setOpen(false);
  }, [searching]);
  useEffect(() => {
    if (!open) return;
    function away(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open, root]);
  return [open, setOpen] as const;
}

/** The search control focused as the search last went away under it, to focus again. */
let keptFocus: string | null = null;

/**
 * Keeps focus on the same control when the search mounts again in place, as it does when the
 * workspace board changes layout under a project chosen from it.
 */
function useKeptFocus(root: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const key = keptFocus;
    keptFocus = null;
    if (key)
      root.current
        ?.querySelector<HTMLElement>(`[data-keep-focus="${key}"]`)
        ?.focus({ preventScroll: true });
    return () => {
      // An unmounting tree is still in the document here, with focus where it was.
      const element = root.current;
      const active = document.activeElement;
      if (element && active instanceof HTMLElement && element.contains(active))
        keptFocus = active.closest('[data-keep-focus]')?.getAttribute('data-keep-focus') ?? null;
    };
  }, [root]);
}

/**
 * Catch's search, over a live board: a glass field and filter button floating at the foot of
 * the board, beside (never over) an open task. It is not a dialog. What is typed and chosen
 * narrows the board in place, so a card that matches can be opened, dragged or carried while
 * the search stays open. Enter opens the best match; Ctrl/⌘Enter captures the words as a task.
 * Escape closes the filter panel, then clears the search, then closes the bar.
 */
export function BoardSearch() {
  const state = board.use();
  const reduced = useReducedMotion();
  const root = useRef<HTMLElement>(null);
  const searching = state.searching;
  const [panel, setPanel] = useFilterCard(root, searching);
  const capture = useCapture();
  const dismiss = useDismiss(root, searching);
  useKeptFocus(root);

  // The columns pad their ends by the bar's height, so nothing is left beneath it for good.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the bar mounts and unmounts with `searching`
  useLayoutEffect(() => {
    const element = root.current;
    // On the root, so the selection bar, which floats from the window, can rise above it too.
    const host = document.documentElement;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      host.style.setProperty('--board-search-space', `${element.offsetHeight + 12}px`);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      host.style.removeProperty('--board-search-space');
    };
  }, [searching]);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (panel) {
      setPanel(false);
      root.current?.querySelector<HTMLElement>('[data-board-filter-trigger]')?.focus();
    } else if (narrowed(board.get())) clearFilters();
    else dismiss();
  }

  return (
    <AnimatePresence>
      {searching && (
        // A soft keyboard that overlays the page (Android, VirtualKeyboard) reports its height
        // as `--keyboard`; the bar rides it to sit snugly above, as the drawer's dock does. It
        // moves by `translate` so the keyboard's frames cost no layout, and the measured bar,
        // and with it the columns' end room, keeps its size.
        <motion.div
          key="search"
          data-board-search-float=""
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-0 z-30 flex justify-center px-6 pb-[max(1.25rem,calc(var(--safe-bottom)+0.75rem))]',
            KEYBOARD_LIFT,
          )}
          initial={{ opacity: 0, y: reduced ? 0 : 16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: reduced ? 0 : 16 }}
          transition={reduced ? { duration: 0 } : springs.smooth}
        >
          <search
            ref={root}
            aria-label="Search the board"
            onKeyDown={onKeyDown}
            className="flex w-full max-w-xl flex-col items-stretch"
          >
            <div className="relative">
              {/* Over the board, outside the bar's measured height: the columns' end room
                  stays as it is while the card opens. */}
              <div className="absolute inset-x-0 bottom-full">
                <FilterPanel open={panel} />
              </div>
              <Chips />
              {capture.error && (
                <p
                  role="alert"
                  className="glass pointer-events-auto mb-3 rounded-[1.25rem] px-4 py-2.5 text-destructive text-sm"
                >
                  {capture.error}
                </p>
              )}
              <div className="pointer-events-auto flex items-end gap-3">
                <SearchField onClose={dismiss} onCapture={capture.create} />
                <FilterButton open={panel} onToggle={() => setPanel(!panel)} />
              </div>
            </div>
          </search>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * Search on a wide board: a column between the navigation rail and the backlog, so nothing
 * floats over the cards. The full inline sort and filter controls fill the scrolling column
 * above the active chips and search field, removing the need for a popup filter card. It
 * narrows the board in place as the floating bar does, and Escape clears active filters and
 * search before closing.
 */
export const BoardSearchSidebar = memo(function BoardSearchSidebar() {
  const state = board.use();
  const reduced = useReducedMotion();
  const root = useRef<HTMLElement>(null);
  const searching = state.searching;
  const capture = useCapture();
  const dismiss = useDismiss(root, searching);
  useKeptFocus(root);

  useLayoutEffect(() => {
    searchSidebarOpen.set(searching);
    return () => searchSidebarOpen.set(false);
  }, [searching]);

  function clearAndFocus() {
    clearFilters();
    // Keep focus inside search if clearing removed the focused control (direction, match or chip).
    root.current?.querySelector<HTMLElement>('[data-board-search-input]')?.focus({
      preventScroll: true,
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (narrowed(board.get())) clearAndFocus();
    else dismiss();
  }

  // Trading places with the Activity sidebar (THR-280), the column stays where it stands and
  // only its content changes: read as search opens (Activity is still open) and as it shuts
  // (Activity has opened), through the presence's `custom` once it has gone.
  const swap = activitySidebarOpen.get();
  return (
    <AnimatePresence initial={false} custom={swap}>
      {searching && (
        <motion.div
          key="sidebar"
          className="relative z-10 flex h-full shrink-0 flex-col overflow-hidden bg-[var(--search-surface)]"
          custom={swap}
          variants={sidebarFrame}
          initial={swap ? 'swapped' : 'shut'}
          animate="open"
          exit="shut"
          transition={reduced ? { duration: 0 } : springs.smooth}
        >
          <motion.div
            className="flex min-h-0 flex-1 flex-col"
            custom={swap}
            variants={sidebarContent}
            transition={reduced ? { duration: 0 } : springs.smooth}
          >
            <search
              ref={root}
              aria-label="Search the board"
              data-docked=""
              onKeyDown={onKeyDown}
              style={{ width: SIDEBAR_WIDTH }}
              // The field ends above an overlaying soft keyboard, and the filters above it give
              // up the room; with no keyboard (`--keyboard: 0px`) the foot is as it was.
              className="flex min-h-0 flex-1 flex-col bg-[var(--search-surface)] px-4 pt-[calc(var(--safe-top)+1.25rem)] pb-[max(1.5rem,calc(var(--safe-bottom)+0.75rem),calc(var(--keyboard)+0.75rem))]"
            >
              <ScrollArea edges className="-mx-1 flex-1 [--scrollbar-inset:0.5rem]">
                <ScrollAreaViewport>
                  {/* Choosing a filter keeps the field's keyboard up, as the filter card does, so
                      the column does not grow under the finger as the keyboard falls. */}
                  <div {...keepFocus} className="px-1 pt-0.5 pb-4">
                    <SidebarFilters />
                  </div>
                </ScrollAreaViewport>
                <ScrollBar />
              </ScrollArea>
              <div className="relative pt-2">
                <Chips onClear={clearAndFocus} />
                {capture.error && (
                  <p
                    role="alert"
                    className="glass mb-3 rounded-[1.25rem] px-4 py-2.5 text-destructive text-sm"
                  >
                    {capture.error}
                  </p>
                )}
                <SearchField onClose={dismiss} onCapture={capture.create} placeholder="Search" />
              </div>
            </search>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
});

/** How the docked search's column opens: out of the rail, or in place of Activity (`swapped`). */
const sidebarFrame: Variants = {
  shut: (swap: boolean) => (swap ? { width: 0, transition: { duration: 0 } } : { width: 0 }),
  swapped: { width: SIDEBAR_WIDTH },
  open: { width: SIDEBAR_WIDTH },
};

/** Its content fades with the column's slide, or on its own where Activity's stood. */
const sidebarContent: Variants = {
  shut: (swap: boolean) => (swap ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0 }),
  swapped: { opacity: 0 },
  open: (swap: boolean) => (swap ? { opacity: 1, transition: curves.enter } : { opacity: 1 }),
};

/**
 * Lifts the floating bar above an overlaying soft keyboard to 0.75rem over it. Its resting
 * padding already covers part of that, so it moves only by the rest; with no keyboard it stays.
 */
const KEYBOARD_LIFT =
  '[translate:0_min(0px,calc(max(1.25rem,var(--safe-bottom)+0.75rem)-0.75rem-var(--keyboard)))]';

/**
 * Catch's filter panel: glass rising above the field. Its views fit between the top of the
 * screen and the bar, which an open keyboard lifts, and keep a floor so they stay usable.
 */
function FilterPanel({ open }: { open: boolean }) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <FilterCard
          key="filters"
          className="mb-3 rounded-[var(--dock-radius)] shadow-[0_10px_30px_-10px_var(--glass-shadow)]"
        >
          <section
            id="board-filter-panel"
            aria-label="Filters and sort"
            className="p-3 [--board-filter-view-max:max(8rem,min(26rem,calc(100dvh-var(--keyboard)-var(--safe-top)-var(--dock-height)-15rem)))]"
          >
            <BoardFilters />
          </section>
        </FilterCard>
      )}
    </AnimatePresence>
  );
}

/** The chips of what narrows the board, on their own glass above the field. */
function Chips({ onClear }: { onClear?: () => void }) {
  const state = board.use();
  const reduced = useReducedMotion();
  const shown = hasChips(state);
  return (
    <AnimatePresence initial={false}>
      {shown && (
        <motion.div
          key="chips"
          className="pointer-events-auto shrink-0 overflow-hidden"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={reduced ? { duration: 0 } : springs.smooth}
        >
          {/* Removing a chip leaves focus, and the keyboard, in the field. */}
          <div {...keepFocus} className="glass mb-3 rounded-[1.25rem] px-2.5 py-2">
            <ActiveFilters state={state} onClear={onClear} />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function SearchField({
  onClose,
  onCapture,
  placeholder = 'Search this board',
}: {
  onClose: () => void;
  onCapture: () => void;
  placeholder?: string;
}) {
  const state = board.use();
  const data = current(state);
  const { filter } = state;
  const visible = visibleIds(state);
  const words = filter.query.trim();
  const best = useMemo(
    () =>
      words
        ? bestMatch(data, filter, (task) => {
            const status = statusById(data.project, task.statusId);
            return status ? isClosed(status.category) : false;
          })
        : undefined,
    [data, filter, words],
  );
  const count = visible?.size ?? 0;
  const summary = !visible
    ? ''
    : count === 0
      ? 'No matching tasks'
      : `${count} matching${best ? `. Enter opens ${identifier(data.project, best) ?? best.title}` : ''}`;

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) return onCapture();
    if (!best) return;
    update({ openTaskId: best.id });
    // The open task takes focus, as choosing a result did; the search stays as it was.
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>('[aria-label="Task"] [aria-label="Task navigation"] button')
        ?.focus({ preventScroll: true }),
    );
  }

  return (
    <div className="glass relative flex h-[var(--dock-height)] min-w-0 flex-1 items-center gap-2 rounded-[var(--dock-radius)] pr-1.5 pl-4">
      <Search className="size-6 shrink-0" aria-hidden />
      <input
        data-board-search-input=""
        data-keep-focus="field"
        type="search"
        aria-label="Search tasks"
        aria-describedby="board-search-summary"
        aria-keyshortcuts="Enter Control+Enter Meta+Enter Escape"
        placeholder={placeholder}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="search"
        value={filter.query}
        onChange={(event) => setFilter({ query: event.target.value })}
        onKeyDown={onKeyDown}
        className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
      />
      <span
        id="board-search-summary"
        aria-live="polite"
        className={cn('shrink-0 text-muted-foreground text-xs tabular-nums', !visible && 'sr-only')}
      >
        <span aria-hidden>{visible ? (count === 0 ? 'None' : `${count} matching`) : ''}</span>
        <span className="sr-only">{summary}</span>
      </span>
      <Hint label="Close search">
        <motion.button
          type="button"
          aria-label="Close search"
          onClick={onClose}
          whileTap={{ scale: 0.88 }}
          transition={springs.snappy}
          className="flex size-[3.25rem] shrink-0 items-center justify-center rounded-[calc(var(--dock-radius)-0.375rem)] bg-foreground/[0.08] outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        >
          <X className="size-5" aria-hidden />
        </motion.button>
      </Hint>
    </div>
  );
}

/** Catch's filter button, with a count of what is chosen while anything is. */
function FilterButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const state = board.use();
  const chosen = chosenFilters(state.filter) + Number(state.sort !== 'priority');
  const label = 'Filter and sort';
  return (
    <Hint label={chosen ? `${label} (${chosen} active)` : label} describe={chosen > 0}>
      <motion.button
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls="board-filter-panel"
        data-board-filter-trigger=""
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          haptics.toggle();
          onToggle();
        }}
        whileTap={{ scale: 0.88 }}
        transition={springs.snappy}
        className={cn(
          'glass relative flex size-[var(--dock-height)] shrink-0 items-center justify-center rounded-[var(--dock-radius)] outline-none transition-colors duration-300 focus-visible:ring-2 focus-visible:ring-ring/70',
          open || chosen ? 'text-brand-link' : 'text-foreground',
        )}
      >
        <SlidersHorizontal className="size-7" strokeWidth={2.25} aria-hidden />
        {chosen > 0 && (
          <span
            aria-hidden
            className="absolute top-2 right-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 font-semibold text-[0.625rem] text-brand-foreground tabular-nums"
          >
            {chosen}
          </span>
        )}
      </motion.button>
    </Hint>
  );
}

/**
 * Quick capture from the bar. A project board captures into its own backlog; the workspace
 * board captures into the project its search is scoped to, and otherwise hands the words to
 * the capture window, which asks for the project.
 */
function useCapture() {
  // The prototype board has no shell, and captures as its own create button does.
  const shell = useContext(ShellContext);
  const [error, setError] = useState('');
  const state = board.use();
  const { project } = current(state);
  const words = state.filter.query.trim();
  const [shownFor, setShownFor] = useState(words);
  if (shownFor !== words) {
    setShownFor(words);
    setError('');
  }
  function create() {
    setError('');
    if (!state.actions || !shell) {
      createBoardTask();
      return;
    }
    // On the workspace board, words become a task where one project alone is chosen.
    const scope = state.filter.projectIds;
    const projectId = project.members ? (scope.length === 1 ? scope[0] : null) : project.id;
    if (!projectId) {
      shell.openPalette('capture', words);
      return;
    }
    if (!words) {
      if (!project.members) createBoardTask();
      else shell.openPalette('capture');
      return;
    }
    try {
      const id = createTask(projectId, { title: words });
      haptics.success();
      setFilter({ query: '' });
      update({ openTaskId: id, backlogFilter: null });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the task. Try again.');
    }
  }
  return { create, error };
}
