import type { Color } from '@throw/shared';
import { ChevronsLeftRight, ChevronsRightLeft, FoldHorizontal, Pencil, Plus } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ShellContext } from '@/components/AppShell/shell';
import { Hint } from '@/components/Hint/Hint';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { entryDelay, useEntryMotion } from '@/lib/entryMotion';
import { cn } from '@/lib/utils';
import { useColumnSpotlightBlocker } from './blockers';
import { drag, makingWay } from './drag';
import { StatusGlyph } from './glyphs';
import { type Category, columnCategory, isAligned, type Project, workspaceLanes } from './model';
import {
  board,
  createTask,
  current,
  useBoardSettings,
  useCollapsedColumns,
  visibleIds,
} from './state';

/** Catch's deck: the content swapped in by folding fades in once the column has mostly resized. */
const CONTENT_FADE = { duration: 0.25, delay: 0.15, ease: 'easeOut' } as const;

type Props = {
  color?: Color | null;
  /** The status id, or the lane on the workspace board, that a strip sends to. */
  columnId: string;
  /**
   * The statuses whose cards the folded strip stands for, where they are not `columnId` itself:
   * a lane's, so a card sent into it lands on the strip.
   */
  homes?: string[];
  name: string;
  category: Category;
  count: number;
  collapsed: boolean;
  onToggle: (collapsed: boolean) => void;
  /** Its place across the board, for the diagonal wave a strip enters in. */
  index: number;
  /** The open column's size. A strip is always `w-16`. */
  className: string;
  /**
   * The open column. `revealed` is true when it was opened in this document rather than shown
   * from the start: its cards then fade in with it and skip their entry (ADR 0013).
   */
  children: (revealed: boolean) => ReactNode;
};

/**
 * A desktop column that folds to a strip and opens again, as a column of Catch's deck does.
 * The root keeps its surface and size through both states and springs between widths; only
 * what is inside is swapped, and fades in once the column has mostly resized, so no card is
 * seen squeezed into a strip's width. The status stripe stays on the root through both states.
 *
 * A strip shows no cards, so a held card is sent to it (ADR 0008): it takes the card at its
 * column's default place without opening or moving under the pointer.
 */
export function BoardColumn({
  color,
  columnId,
  homes,
  name,
  category,
  count,
  collapsed,
  onToggle,
  index,
  className,
  children,
}: Props) {
  const [settings] = useBoardSettings();
  const reduced = useReducedMotion();
  const [was, setWas] = useState(collapsed);
  const [toggled, setToggled] = useState(false);
  if (collapsed !== was) {
    setWas(collapsed);
    setToggled(true);
  }
  // The control that folded or opened the column goes as it does; focus moves to the one that
  // takes its place, so a keyboard keeps its place on the board.
  const root = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    root.current
      ?.querySelector<HTMLElement>('[data-column-toggle]')
      ?.focus({ preventScroll: true });
  });
  const menu = { columnId, name, collapsed, onToggle };
  return (
    <ColumnMenuContext value={menu}>
      <section
        ref={root}
        onClickCapture={(event) => {
          const control =
            event.target instanceof Element && event.target.closest('[data-column-toggle]');
          refocus.current = Boolean(control) && document.activeElement === control;
        }}
        // Folded, the strip is all there is of the column; open, the column names itself.
        aria-label={collapsed ? name : undefined}
        data-column={columnId}
        data-column-color={color ?? undefined}
        data-collapsed={collapsed ? '' : undefined}
        data-surface={settings.surfaces ? '' : undefined}
        className={cn(
          // Folds and opens on the transition in styles.css (`.board-column[data-column]`).
          'board-column group/column relative mt-[calc(var(--safe-top)+1.25rem)] mb-6 flex min-h-0 shrink-0 flex-col rounded-3xl',
          collapsed ? 'min-w-16 max-w-16 grow-0 basis-16' : className,
        )}
      >
        {color && (
          <span
            aria-hidden
            data-column-stripe=""
            className="pointer-events-none absolute inset-x-4 top-2 z-10 h-1 rounded-full bg-[var(--column-accent)]"
          />
        )}
        <motion.div
          key={collapsed ? 'collapsed' : 'open'}
          className="flex min-h-0 flex-1 flex-col"
          initial={toggled && !reduced ? { opacity: 0 } : false}
          animate={{ opacity: 1 }}
          transition={reduced ? { duration: 0 } : CONTENT_FADE}
        >
          {collapsed ? (
            <ColumnStrip
              columnId={columnId}
              homes={homes}
              name={name}
              category={category}
              count={count}
              index={index}
              revealed={toggled}
              onExpand={() => onToggle(false)}
            />
          ) : (
            children(toggled)
          )}
        </motion.div>
      </section>
    </ColumnMenuContext>
  );
}

type ColumnMenu = {
  columnId: string;
  name: string;
  collapsed: boolean;
  onToggle: (collapsed: boolean) => void;
};

/** The column a header or strip belongs to, for its right-click menu. */
const ColumnMenuContext = createContext<ColumnMenu | null>(null);

/**
 * A right click on a desktop column's header or folded strip: add a task to it, fold it or the
 * others, have it fold while empty, and edit its status. The workspace board's lanes span projects, so they only fold. Off while a card is held, when the header is only a header.
 */
function ColumnContextMenu({ children }: { children: ReactNode }) {
  const menu = useContext(ColumnMenuContext);
  const held = drag.use();
  if (!menu) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={makingWay(held)}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        aria-label={`${menu.name} column actions`}
        data-column-menu={menu.columnId}
        className="w-56"
      >
        <ColumnMenuItems menu={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function ColumnMenuItems({ menu }: { menu: ColumnMenu }) {
  const { columnId, name, collapsed, onToggle } = menu;
  const state = board.use();
  const shell = useContext(ShellContext);
  const status = columnCategory(columnId) === null;
  // The prototype makes mock tasks without actions; the workspace board captures elsewhere.
  const canAdd = status && (!state.actions || state.actions.create !== undefined);
  // Only a real project's own board has a status to edit in its settings.
  const settingsProject = shell && !shell.crossBoard ? shell.project : undefined;
  return (
    <>
      <ContextMenuLabel>{name}</ContextMenuLabel>
      {canAdd && (
        <ContextMenuItem onSelect={() => createTask(columnId)}>
          <Plus aria-hidden />
          Add task
        </ContextMenuItem>
      )}
      <ContextMenuGroup>
        <ContextMenuItem onSelect={() => onToggle(!collapsed)}>
          {collapsed ? <ChevronsLeftRight aria-hidden /> : <ChevronsRightLeft aria-hidden />}
          {collapsed ? 'Expand column' : 'Collapse column'}
        </ContextMenuItem>
        {state.boards.length > 0 && <FoldAllItems menu={menu} project={current(state).project} />}
        {state.boards.length > 0 && (
          <AutoFoldItem columnId={columnId} project={current(state).project} />
        )}
      </ContextMenuGroup>
      {status && settingsProject && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => shell?.goProjectSettings(settingsProject, 'statuses')}>
            <Pencil aria-hidden />
            Edit status…
          </ContextMenuItem>
        </>
      )}
    </>
  );
}

/** Folds the board's other columns, or opens them all, where that changes something. */
function FoldAllItems({
  menu: { columnId, collapsed },
  project,
}: {
  menu: ColumnMenu;
  project: Project;
}) {
  const { isCollapsed, setCollapsed } = useCollapsedColumns(project);
  const state = board.use();
  const columns =
    project.members !== undefined && !isAligned(project)
      ? workspaceLanes(project, state.filter.projectIds).map((lane) => lane.id)
      : project.statuses.filter((item) => item.category === 'active').map((item) => item.id);
  const others = columns.filter((id) => id !== columnId);
  return (
    <>
      {others.some((id) => !isCollapsed(id)) && (
        <ContextMenuItem
          onSelect={() => {
            for (const id of others) setCollapsed(id, true);
          }}
        >
          <ChevronsRightLeft aria-hidden />
          Collapse other columns
        </ContextMenuItem>
      )}
      {columns.filter((id) => isCollapsed(id)).length > (collapsed ? 1 : 0) && (
        <ContextMenuItem
          onSelect={() => {
            for (const id of columns) setCollapsed(id, false);
          }}
        >
          <ChevronsLeftRight aria-hidden />
          Expand all columns
        </ContextMenuItem>
      )}
    </>
  );
}

/** Folds the column by itself while it holds no cards, and opens it when one arrives. */
function AutoFoldItem({ columnId, project }: { columnId: string; project: Project }) {
  const { foldsWhenEmpty, setFoldsWhenEmpty } = useCollapsedColumns(project);
  return (
    <ContextMenuCheckboxItem
      checked={foldsWhenEmpty(columnId)}
      onCheckedChange={(checked) => setFoldsWhenEmpty(columnId, checked === true)}
    >
      <FoldHorizontal aria-hidden />
      Auto-collapse when empty
    </ContextMenuCheckboxItem>
  );
}

/**
 * A folded column: its status rotated as Catch's deck draws it, with its glyph and count. The
 * whole strip opens it, and under a held card it is the status's dropzone.
 */
function ColumnStrip({
  columnId,
  homes = [],
  name,
  category,
  count,
  index,
  revealed,
  onExpand,
}: {
  columnId: string;
  homes?: string[];
  name: string;
  category: Category;
  count: number;
  index: number;
  /** Folded in this document: it fades in with the column and skips its entry. */
  revealed: boolean;
  onExpand: () => void;
}) {
  const state = board.use();
  const held = drag.use();
  const reduced = useReducedMotion();
  const activeBoard = state.boards.length > 0 ? current(state) : null;
  const over =
    makingWay(held) && held.target?.kind === 'status' && held.target.statusId === columnId;
  const hasBlocker = useColumnSpotlightBlocker(
    columnId,
    activeBoard?.project ?? null,
    state.subtasksAsCards,
    activeBoard ? visibleIds(state) : null,
    !makingWay(held),
  );
  const entry = useEntryMotion(`column:${columnId}`, true, entryDelay(index), revealed);
  return (
    <ColumnContextMenu>
      <motion.div className="flex min-h-0 flex-1 flex-col" style={entry}>
        <Hint label={`Expand ${name} column`} side="bottom">
          <button
            type="button"
            aria-label={`Expand ${name} column`}
            aria-expanded={false}
            data-column-toggle=""
            data-drop-status={columnId}
            data-status-home={[columnId, ...homes].join(' ')}
            data-over={over ? '' : undefined}
            data-spotlight={hasBlocker ? 'blocker' : undefined}
            data-spotlight-instant={reduced ? '' : undefined}
            onClick={onExpand}
            className={cn(
              'board-column column-strip spotlight-strip flex min-h-0 flex-1 flex-col items-center gap-3 rounded-3xl pt-[1.1875rem] pb-4 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/60',
              over && 'text-foreground',
            )}
          >
            <StatusGlyph
              category={category}
              className="size-4 text-[color:var(--column-accent,currentColor)]"
            />
            <span className="min-h-0 truncate font-display font-semibold text-base text-[color:var(--column-label,var(--foreground))] tracking-[-0.01em] [writing-mode:vertical-rl]">
              {name}
            </span>
            <span className="rounded-full bg-foreground/[0.07] px-1.5 py-0.5 text-xs tabular-nums">
              {count}
            </span>
          </button>
        </Hint>
      </motion.div>
    </ColumnContextMenu>
  );
}

/**
 * The open column's header, which folds it, as Catch's deck does: the whole header is the
 * control, so it needs no hover to find on a mouse and is a large target on a touch screen.
 * While a card is held it is only a header.
 */
export function ColumnHeader({
  name,
  count,
  category,
  onCollapse,
}: {
  name: string;
  count: number;
  /** Shown beside the name on category columns and colored status columns. */
  category?: Category;
  onCollapse: () => void;
}) {
  const held = drag.use();
  const holding = makingWay(held);
  return (
    <ColumnContextMenu>
      <div className="column-head flex h-14 shrink-0 items-center px-2.5">
        <h2 className="min-w-0 flex-1">
          <Hint label={`Collapse ${name} column`} side="bottom" disabled={holding}>
            <button
              type="button"
              aria-label={`Collapse ${name} column`}
              aria-expanded
              data-column-toggle=""
              onClick={onCollapse}
              className={cn(
                'group/header flex h-11 w-full items-center gap-2.5 rounded-2xl pr-2 pl-2.5 text-left outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
                !holding && 'hover:bg-foreground/[0.04]',
              )}
            >
              {category && (
                <StatusGlyph
                  category={category}
                  className="size-4 text-[color:var(--column-accent,var(--muted-foreground))]"
                />
              )}
              <span className="truncate font-display font-semibold text-lg text-[color:var(--column-label,currentColor)] tracking-[-0.01em]">
                {name}
              </span>
              <span className="rounded-full bg-foreground/[0.07] px-2 py-0.5 text-muted-foreground text-xs tabular-nums">
                {count}
              </span>
              <span className="flex-1" />
              <ChevronsRightLeft
                aria-hidden
                className={cn(
                  'size-4 shrink-0 text-muted-foreground transition-opacity group-hover/header:text-foreground',
                  holding && 'opacity-0',
                )}
              />
            </button>
          </Hint>
        </h2>
      </div>
    </ColumnContextMenu>
  );
}
