# The boards: where the code is

A map of both boards, their cards and the dependency graph. [The index](README.md) says how paths
are shortened.

Behavior: `docs/spec.md`, "The project board" to "The dependency graph". Decisions: ADR 0008
(drag), 0009 (the drawer).

## The two boards

The project board uses the shared Board components on synced tasks and statuses.

The cross-project board (`Board/WorkspaceBoard.tsx`) adapts every project of the workspace into
one virtual project (`workspaceBoardData` in `Board/selection.ts`; a task's own project comes from
`projectOf`) whose columns mirror the shown projects' statuses (`workspaceLanes` in
`Board/model.ts`): a category whose statuses match by normalized name across them is a lane per
status (`lane:<category>:<name>`, `laneOf`), and one that differs is a single
`category:<category>` column. A column's id is its drop target and fold key, and `statusColumn`
finds a status's column for the scope; a drop sends each card to its own project's status of a
lane's name, or its default in the category (`resolveSend`, `laneStatus`).

When every category is lanes, `alignedBoard` hands the store a board whose statuses (and tasks'
and members' statuses) are the lane ids, which the boundary draws with the project board's
`DesktopBoard` / `PhoneBoard` (`isAligned`); `alignedWrites` in `Board/boundary.ts` turns lane ids
back into each task's own status (`ownStatusId`).

The desktop boards render at every step of the task pane's slide or its edge being dragged, so their
columns (`StatusColumn`, `FoldingLane`) are memoized and read the board, folds and settings
themselves: hand them nothing that is new on each render (THR-384, `e2e/board-redraws.spec.ts`).

A scope change that swaps the two layouts cross-fades through a `layout` view transition
(`crossFadeLayout` in `lib/pageTransition.ts`, started from `Board/state.ts`). The cross-project
board's Projects filter is `BoardFilter.projectIds`, kept per workspace on the device by
`Board/state.ts` (`throw-board-projects:<board id>`), and only the chosen projects' statuses are
mirrored.

## The compact board beside a task

When the board beside an open desktop pane would rest narrower than `COMPACT_BELOW` (an unfolded
foldable or a narrow window), both desktop boards take a phone's layout in that half
(`Board/CompactSplitBoard.tsx`): columns page one at a time under the `FlowTrack` (the pager is
`useColumnPager`, shared with `PhoneBoard`), and the project board's backlog and closed rails
become views under a switch in a Catch-style dock at the half's foot. It slides away as a list
scrolls down and back as it scrolls up (`useDockScroll`), and a held card's status targets take
its face.

`useBoardHandoff` carries the column in view and list scrolls between the two layouts, and
`LayoutMorph` morphs from one to the other: copies of the cards on screen fly to their new places,
rails and the dock slide off or in at their edges, and only the surfaces behind the cards fade;
the new headers wait for the old ones to go, and each landed card fades from its copy into itself.
Each copy keeps a `clip-path` turning from what cut its card off where it stood (its list's
scroll, a sticky rail) to what cuts it off where it lands, so a part-scrolled card never draws
over a header or `FlowTrack`, and a mask carrying its list's edge fade (`[data-edges]`,
`[data-seam]`) across with it.

Each layout takes its resting width at once, clipped by the half while the pane slides
(`useWidening` for the full one), and the board stops following the row's width meanwhile
(`useWidth`'s `hold`). The pane's slide steps by painted frames, so mounting a layout costs no
motion, and the pane holds BlockNote back until it has opened, as the phone's task screen does.

The compact layout opens on the open task's own view and column, and draws each other view the
first time it is shown.

## Fades at a desktop board's sides

Columns that run on past either end of a desktop board fade out there (`[data-side-fade]` in
`styles.css`, shown by `ScrollArea`'s `sides` marks on the `[data-seam]` scroller): page-coloured
scrims, not a mask, at the board's start on the left, and on the right at an open pane's seam or
the window's edge (`SeamFades`). A sticky rail carries its own at its inner edge, so the fade
moves with it as laid out and nothing restyles the scroller per frame (THR-244). The boards'
sideways viewports take no touch layer (`ScrollAreaViewport`'s `sideways`).

## Marks on cards

Board cards show a pull request mark from `TaskPullRequestsContext` (`Board/githubLinks.ts`),
previewed on hover with a mouse.

Board cards count their comments from `TaskCommentsContext` (`Board/comments.ts`), filled in jade
while some are unread.

A parent card's subtask tab rolls up its open subtasks' blockers (`subtaskBlockers`): red while
one waits on a task outside the parent, quiet while they only wait on each other. Each blocked
subtask row has its own mark. Every mark spotlights its blockers on hover, or on a tablet hold
(`Board/useBlockerHold.ts`), keeping the parent card lit as the spotlight's `owner`.

## The rails

The desktop backlog and closed rails are one masonry grid at any width (`Board/Gallery.tsx` on
`lib/masonry.ts`, Catch's `NoteGrid` springs): a single column, a width their inner edge was
dragged to (`SplitHandle`, kept by `useRailWidths` in `Board/state.ts`) or a gallery across the
board. `railGeometry` and `useRailSpring` in `Board/SideZone.tsx` spring a rail only when its
state changes and track its width exactly as the row or its edge is resized.

A mouse resting on the backlog strip peeks it open over the columns (`BoardState.railPeek`, timed
by `Board/railPeek.ts`): `railGeometry` draws it at its panel width while the columns keep the
strip's room, and any click in it, its edge or `[` opens it for good.

## Subtasks

A card's subtask list springs its own height (`useUnfold` in `Board/SubtaskUnderlay.tsx`); the
gallery measures it at its end (`settleSubtaskLists`) and moves the cards below with the same
spring from the same paint, each keeping its column while only heights change.

With subtasks as cards (the shown board's setting), an open parent steps aside from both boards
while its subtasks stand for it (`parentsAside` and `isCard` in `Board/model.ts`, read by
`listTasks`, `countIn` and `facetCounts`), and each subtask card's footer names its parent in a
pill that opens it (`ParentMark` in `Board/TaskCard.tsx`). Without it, an open subtask of a closed
parent (and one finished after its parent) is still a card of its own (`subtasksAlone`, THR-288),
left out of the parent's underlay; `cardIdOf` names the card a task is shown on for filters and
counts.

## Board settings

Board display settings are a device default (`throw-board-settings`) that each project board can
override setting by setting (THR-299, `Board/boardSettings.ts`): only its overrides are kept,
under `throw-board-settings:<project id>`, parsed field by field so a bad one drops alone. The
workspace board never overrides (`overrideTarget`), and Scrollbars stays app-wide.
`useBoardSettings` reads the board on screen's effective settings, and the store's
`subtasksAsCards` follows them (`followSubtasksAsCards`). `BoardSettingsControls` opens on This
board for a project board, a reset beside the name of each setting it sets (`ResetSetting`),
beside a Default scope; Settings → General passes `boardId={null}` and project settings' General
page the project's id.

## Folded columns

Desktop columns on both boards fold to a strip, as Catch's deck does (`Board/BoardColumn.tsx`,
remembered per project by `useCollapsedColumns` in `Board/state.ts`). A phone's project board
reads the same folds: its pager skips folded columns, which stay as short handles on `FlowTrack`
that open them again (`phoneColumns` in `Board/PhoneBoard.tsx`). Every segment and handle on the
track carries its column's count as the filter leaves it (`countIn`), and the column on screen
folds from the end of the row naming it.

A column can also fold itself while it holds no cards (THR-291, "Auto-collapse when empty"), set
per device, board and column from its desktop menu or, in a phone's layout, from the fold button
at the end of the track's name row, which a tap grows into Open, Auto and Fold and a hold folds at
once; Open and Fold there turn it off, and Auto again folds an empty column opened by hand
(`Board/ColumnFold.tsx`, through `Folding.auto`).

`throw-board-auto-fold:<board id>` keeps each such column's fold and whether it was empty when
last seen, and a `board` subscriber in `state.ts` (`settleAutoFolds`) folds or opens it as it
empties or fills, which also ends a fold made by hand (`setCollapsed` writes there while it is
on). While the rows a device starts from catch up with the server (`catchingUp`), a column that
merely differs from when it was last seen waits, since those rows can be older than what it
last showed; one that changes on screen, as by a drop, does not. A change that an earlier page sent
and that still shows over a task counts as catching up too (`useCatchingUp` in `Board/boundary.ts`),
until it streams or is given up. Offline nothing waits. Empty
counts every card, not what the search or filters leave; held sync waits, so a column never
folds under a drag, and a strip takes a drop as before and opens with it, the landing copy
keeping to the card's width while its column opens (`followWidth` in `drag.ts`). A keyboard
carry opens one for its focused card and folds it again if the card moves on or is put back
(`carryOpened`).

## Search, filters and sort

Both boards narrow in place: the board store holds a filter and a temporary sort
(`Board/filter.ts`, applied by `listTasks` and `countIn`), set from the desktop boards' search bar
(`components/BoardSearch`, docked as a sidebar on wide boards) or the phone drawer's search;
Ctrl/⌘K opens the palette only away from boards. Its Links filters read `BoardData.relations`,
which the boundaries derive with `boardRelations` (`Board/blockers.ts`) from the cards' own
blockers, so Blocked matches the blocked mark; the prototype has none and hides them. A sorted
list is `data-drop-send`: drops there send. The Updated sort reads each task's activity log
(`updatedAtByTask`).

## Moving cards

Cards move on both boards by drag, keyboard, phone long press and the move drawer (ADR 0008). A
move that is not a drag (the task pane, a menu, a bulk move, the keyboard carry, sync, a filter)
is animated from the old layout by `Board/rearrange.tsx`: a class component in `CardList` reads
`[data-rearrange]` places in `getSnapshotBeforeUpdate` and again after the commit, springs what
changed place (`springs.smooth`), flies a card between visible columns as a still copy, and lets
one go into its folded column or fade. A held card settles it all at once, and reduced motion
skips it.

A dragged selection lands card by card (`Board/landing.ts`): behind the lead's copy, each other
card leaves the stack on a copy of its own, staggered, for its landed place (or its list's edge,
or its status's tile), while `rearrange.tsx` springs the cards around them and leaves the landing
ones alone; the real cards show once every copy is home.

## Selections

A selection (Ctrl/⌘/Shift click or right click on desktop, long press on a phone) is edited
together through `Board/SelectionActions.tsx`: the desktop `SelectionBar` and the phone
`MovePanel` share its controls, and the boundaries supply the priority, size and tag panels and
the trash action (`components/BulkActions`) through `SelectionContentContext`, so the prototype
only moves. On a phone the move target trades places with the dock (the Drawer's `MoveFace`) and
`MovePanel`'s views fade across on the drawer's spring; a leaving one is inert and frozen at what
it last showed. A selection made in the open backlog or on the closed tasks' page floats at the
screen's foot over that list (the Drawer's `floatMove`).

## The prototype and the board store

The board's interaction was worked out in a prototype on mock data: `/prototype/board`, in
development builds only, with its components in `apps/web/src/components/Board`. It keeps mock
data and shares the components and the drag engine (`Board/drag.ts`) with the real project board.
`Board/ProjectBoard.tsx` adapts collections and task actions at the boundary; `Board/selection.ts`
selects visible rows. `Board/state.ts` holds incoming sync while a card is held and turns drops
into `moveTask` and `sendTask` calls; `Board/carry.ts` is the keyboard carry. The collection hooks
hold their last rows through a reconnect's full snapshot (`lib/steadyRows.ts`), so the board does
not unmount while a shape reloads.

## The dependency graph

The dependency graph (`components/DependencyGraph`) is either board seen as its blocking
relations, at `view=graph` (`ShellState.showView`; the rail's Dependency graph button and the
phone switcher's footer switch, and `pageAt` cross-fades between the two; the shell reads `view`
from the rendered match, not the location, so the transition captures the view it leaves). Its
nodes, edges and controls settle in on every arrival as a board's cards do (`useEntryMotion`,
staggered by layer); nodes joining a graph on screen pop in. The boundaries render it in place of
the board, so the task pane, task screens, search and filters are the board's own. `graphModel.ts`
turns the board's data, relations and `TaskBlockersContext` into nodes and edges (states match the
cards' blocked mark), `layout.ts` is the pure layered layout and `analysis.ts` the critical path,
reachability and bottleneck counts, all unit tested. `viewport.ts` pans and zooms by motion
values; the canvas fits itself until moved. It finds double taps itself from the pointer events
(`onTap`; `doubleTapScale` says how far they zoom, and `onPointerMove` zooms while the second tap
is held and slides), only on the empty canvas: a tap on a card opens its task at once, so no card
waits for a second tap.

A parent is the group its subtasks stand in (THR-191): `dependencyGraph` returns `groups` (parent
id to the subtask nodes drawn inside) and marks the parent's node with `subtasks` (`isGroup`);
`layoutGraph` lays each group's members out first, with zero-sized ports pinned to its first and
last layers for edges that leave it, then lays the groups out as sized boxes, and `GraphCanvas`
draws them as `GraphGroupFrame`s beneath the edges and cards.
