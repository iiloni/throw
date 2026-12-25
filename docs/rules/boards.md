---
paths:
  - "apps/web/src/components/Board/**"
  - "apps/web/src/components/BoardSearch/**"
  - "apps/web/src/components/BulkActions/**"
  - "apps/web/src/components/DependencyGraph/**"
  - "apps/web/src/components/Drawer/**"
  - "apps/web/src/components/Activity/**"
  - "apps/web/src/components/TaskDetails/**"
---

# Boards, the drawer on them and the task view

- The drawer draws a screen's dock, pages and backlog in the shell (`DrawerHost`), outside
  the screen's React tree, so they read the shell's contexts. A board boundary's contexts
  reach them through `Board/drawerBridge.tsx`: a context the boundary adds for its cards or
  task content joins `BoardDrawerBridge`, or drawer content reads its default.
- The board stays painted under a drawer page; while search rests over all of it
  (`useCoverBoard`, `isBoardCovered`) its cards change place at once rather than moving under
  the glass.
- The prototype (`/prototype/board`, development only) shares these components and the drag
  engine on mock data. Data and actions come in at the boundaries (`ProjectBoard.tsx`,
  `WorkspaceBoard.tsx`), and the prototype supplies none of the contexts they add.
- The drag engine reads its targets from `data-` attributes, listed at the top of `drag.ts`. A
  component that drops one silently stops being a target (ADR 0008).

Maps of the code: `docs/code/boards.md`, `tasks.md` and `activity.md`. Read the part you are
changing first.
