import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useRef } from 'react';
import {
  BoardSearch,
  BoardSearchSidebar,
  SEARCH_SIDEBAR_MIN,
  SEARCH_SPACE,
} from '@/components/BoardSearch/BoardSearch';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { BoardColumn, ColumnHeader } from './BoardColumn';
import { useSpotlightCleanup } from './blockers';
import {
  CompactFrame,
  CompactPager,
  useBoardHandoff,
  useCompactBoard,
  useWidening,
} from './CompactSplitBoard';
import {
  BoardUnderPane,
  boardRestWidth,
  OpenTaskPane,
  SelectionBar,
  usePaneCover,
  usePaneSpace,
  useWidth,
} from './DesktopBoard';
import { drag, makingWay } from './drag';
import { PriorityIcon } from './glyphs';
import { LayoutMorph } from './LayoutMorph';
import {
  type Lane,
  laneOf,
  laneStatus,
  priorityName,
  projectOf,
  shownMembers,
  statusById,
  workspaceLanes,
} from './model';
import { StatusTile } from './StatusTile';
import {
  bandsOf,
  board,
  countIn,
  current,
  type ListId,
  listTasks,
  useBoardSettings,
  useCollapsedColumns,
} from './state';
import { TaskCard } from './TaskCard';

/**
 * The projects a lane belongs to, where not every shown project has it: a workflow of its own
 * among others, named by its projects' icons in their colors.
 */
function LaneProjects({ lane }: { lane: Lane }) {
  const state = board.use();
  const { project } = current(state);
  const shown = shownMembers(project, state.filter.projectIds);
  if (lane.projectIds.length >= shown.length) return null;
  const owners = shown.filter((member) => lane.projectIds.includes(member.id));
  const names = owners.map((member) => member.name).join(', ');
  return (
    <span
      role="img"
      aria-label={`Only in ${names}`}
      title={`Only in ${names}`}
      className="flex shrink-0 items-center gap-1"
    >
      {owners.map((member) => (
        <span key={member.id} data-color={member.color} className="flex">
          <ProjectIcon name={member.icon} className="size-3.5 text-tint-accent" />
        </span>
      ))}
    </span>
  );
}

/** The lane a board opens on: its first active one, or its first. */
export function firstLane(lanes: Lane[]) {
  return (lanes.find((lane) => lane.category === 'active') ?? lanes[0])?.id ?? null;
}

/**
 * The cross-project board on a wide screen: the shown projects' statuses mirrored as lanes side
 * by side, in the order work moves, each banded by priority. A wide column lays each band out
 * as a masonry grid.
 */
export function WorkspaceDesktopBoard() {
  useSpotlightCleanup();
  const state = board.use();
  const { project } = current(state);
  const lanes = workspaceLanes(project, state.filter.projectIds);
  const [frame, frameWidth] = useWidth();
  const { isCollapsed, setCollapsed } = useCollapsedColumns(project);
  const docked = frameWidth >= SEARCH_SIDEBAR_MIN;
  const paneSpace = usePaneSpace(state, frameWidth);
  // Beside a task on a narrow window or an unfolded foldable, one lane a page, as on a phone.
  const restWidth = boardRestWidth({
    frameWidth,
    rowWidth: 0,
    searching: state.searching,
    paneSpace,
  });
  const compact = useCompactBoard(restWidth, state.openTaskId !== null && paneSpace === 0);
  const row = useRef<HTMLDivElement>(null);
  const handoff = useBoardHandoff(row, compact, project.id);
  const widening = useWidening(compact, restWidth, row);
  const reduced = useReducedMotion() ?? false;
  const paneCover = usePaneCover(state);
  return (
    <div className="flex h-full overflow-hidden">
      <div ref={frame} className="flex min-w-0 flex-1">
        <BoardUnderPane {...paneCover}>
          {docked && <BoardSearchSidebar />}
          <div
            ref={row}
            className={cn(
              'relative flex min-w-0 flex-1',
              (compact || widening !== null) && 'overflow-hidden',
            )}
          >
            {compact ? (
              <CompactFrame width={restWidth}>
                <CompactPager
                  columns={lanes}
                  handoff={handoff}
                  start={firstLane(lanes)}
                  origin={(column) => column.id}
                  page={(column) => <LaneColumn lane={column as Lane} />}
                />
              </CompactFrame>
            ) : (
              <ScrollArea
                sides
                data-seam=""
                data-board-layout=""
                className="min-w-0 flex-1"
                style={widening === null ? undefined : { width: widening, flex: 'none' }}
              >
                <ScrollAreaViewport
                  data-autoscroll-x=""
                  className="[&>div]:!flex-row [&>div]:h-full [&>div]:gap-3 [&>div]:px-6"
                >
                  {lanes.map((lane, index) => (
                    <BoardColumn
                      key={lane.id}
                      columnId={lane.id}
                      homes={lane.statusIds}
                      color={lane.color}
                      name={lane.name}
                      category={lane.category}
                      count={countIn(state, lane.id)}
                      collapsed={isCollapsed(lane.id)}
                      onToggle={(value) => setCollapsed(lane.id, value)}
                      index={index}
                      className="min-w-[18rem] max-w-[200rem] grow basis-[18rem]"
                    >
                      {() => (
                        <LaneColumn lane={lane} onCollapse={() => setCollapsed(lane.id, true)} />
                      )}
                    </BoardColumn>
                  ))}
                </ScrollAreaViewport>
                <ScrollBar orientation="horizontal" />
              </ScrollArea>
            )}
            {!docked && <BoardSearch />}
            <SelectionBar />
            <LayoutMorph root={row} compact={compact} reduced={reduced} />
          </div>
        </BoardUnderPane>
        <OpenTaskPane frameWidth={frameWidth} cover={paneCover.cover} />
      </div>
    </div>
  );
}

/**
 * One lane across the shown projects: each project's status of its name. Under a single held
 * card it turns, in place, into that card's own status of the lane, or where the card's project
 * has none, says where the card would go instead (its project's default status in the lane's
 * category, unless it is in that category already). Under several, the column takes them all,
 * each as it would alone. Folded, its strip takes either as the column would.
 */
function LaneColumn({
  lane,
  onCollapse,
}: {
  lane: Lane;
  /** Without it, no header: the compact board names the column in its flow track, and folds it there. */
  onCollapse?: () => void;
}) {
  const state = board.use();
  const [settings] = useBoardSettings();
  const held = drag.use();
  const reduced = useReducedMotion();
  const { project, tasks } = current(state);
  const target = lane.id;
  const listId: ListId = target;
  const dragging = makingWay(held);
  const aimed = dragging ? held.target : null;
  const lead = dragging && held.ids.length === 1 ? tasks.find((t) => t.id === held.ids[0]) : null;
  const own = lead ? projectOf(project, lead) : null;
  const exact = own?.statuses.find((status) => laneOf(status) === target);
  // Without a status of the lane's name, the card goes where the lane itself sends it: its
  // project's default in the category, or nowhere when it is in that category already.
  const instead = lead && own && !exact ? laneStatus(own, lead, target) : null;
  const holding = lead && own ? statusById(own, lead.statusId) : undefined;
  const over =
    aimed?.kind === 'status' && (aimed.statusId === target || aimed.statusId === exact?.id);
  const count = countIn(state, target);
  const name = lane.name;
  const bands = bandsOf(state, listTasks(state, listId));

  return (
    <section
      aria-label={name}
      data-drop-status={target}
      data-status-home={[target, ...lane.statusIds].join(' ')}
      data-over={over ? '' : undefined}
      className="board-column relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl"
    >
      {onCollapse && (
        <ColumnHeader
          name={name}
          count={count}
          category={lane.category}
          detail={<LaneProjects lane={lane} />}
          onCollapse={onCollapse}
        />
      )}
      <ScrollArea edges className="card-scroller min-h-0 flex-1 [--scrollbar-inset:0.5rem]">
        <ScrollAreaViewport data-autoscroll="">
          <div className="flex flex-col px-3.5 pt-1" style={{ paddingBottom: SEARCH_SPACE }}>
            {bands.map((band) => (
              <section
                key={band.priority ?? 'size'}
                aria-label={band.priority ? priorityName(project, band.priority) : undefined}
              >
                {band.priority !== null && (
                  <div className="zone-header" data-mode={settings.zoneLabels ? 'label' : 'hidden'}>
                    <div className="zone-header-face">
                      <span className="truncate">{priorityName(project, band.priority)}</span>
                      <PriorityIcon priority={band.priority} className="zone-chevron" />
                    </div>
                  </div>
                )}
                {/* Masonry once the column is wide enough for two cards abreast. */}
                <div className="gap-3 [column-width:16rem]">
                  {band.tasks.map((task) => (
                    <div key={task.id} data-slot={task.id} className="break-inside-avoid pb-3">
                      <TaskCard task={task} />
                    </div>
                  ))}
                </div>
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
      <AnimatePresence>
        {over && (
          <motion.div
            key="targets"
            className="absolute inset-0 flex flex-col gap-2.5 bg-background/70 p-3 pt-4 backdrop-blur-sm"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.14 }}
          >
            <p className="px-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]">
              {own ? (exact ? `${own.name} · ${exact.name}` : `${own.name} has no ${name}`) : name}
            </p>
            {exact ? (
              <StatusTile status={exact} />
            ) : lead ? (
              <p className="flex flex-1 items-center justify-center rounded-2xl border border-brand bg-accent px-4 text-center font-medium text-sm">
                {instead ? `Move to ${instead.name}` : `Stays in ${holding?.name ?? 'its status'}`}
              </p>
            ) : (
              <p className="flex flex-1 items-center justify-center rounded-2xl border border-brand bg-accent px-4 text-center font-medium text-sm">
                Move {held?.ids.length} to {name.toLowerCase()}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
