# The app shell: where the code is

A map of the rail, phone switcher, drawer, page motion, settings, shortcuts and accounts. [The
index](README.md) says how paths are shortened.

Behavior: `docs/spec.md`, "Navigation". Decisions: ADR 0009 (the drawer), 0013 (page motion),
0016 (accounts), 0018 (admins and invites), 0019 (project icons).

## What the shell owns

The app shell owns workspace and project management, a desktop navigation rail and remembered
navigation.

## The desktop rail

The rail springs its width by painted frames (`useNavRail` in `lib/navRail.ts`): its labels,
badges, project menus and lockup are laid out for the open rail, clipped, and faded by how open it
is (`--rail-open`, `rail-label` / `rail-shut` in `styles.css`), never swapped mid-spring, and
while it moves `railSlide` hands boards their resting width once (`useWidth`, which reads
`pageSlide`: the rail's slide and the Activity sidebar's `sidebarSlide`).

The rail reads in three groups (THR-269): the workspace's places (Search, Activity, All projects
and, on a board, Dependency graph) in a `Workspace` nav that never scrolls; the `Projects` nav
under its `RailHeading` (a label open, a short rule shut), the only part that scrolls; and a foot
under a hairline (the sync notice, Quiet mode, Settings, the account, the toggle). Project rows are `tall`
(48 px, for their app icons); the rest are 44 px.

A short rail folds (`docs/spec.md`, "Desktop"). `useRailShort` in `lib/railShort.ts` measures the
`aside` and adds up what the whole rail would take from constants, so a change to the height of any
fixed part changes `FIXED` too: `e2e/nav-rail.spec.ts` finds the limit and checks that the projects
still fit there. `RailFold` springs the parts away, and `AppShell` builds Dependency graph, Quiet
mode and Settings once, for the rail or for `AccountSwitcher`'s `menu`. `ShellMenu` draws the mark
when `branded`, and other screens read `ShellState.railShort`. The number of projects and whether
there is a quiet mode are remembered on the device, so a start draws the right rail at once.

The sync notice is a row of its own, `SyncIndicator/RailSyncNotice.tsx`; headers keep the pill of
`SyncIndicator.tsx`, and both take their words from `syncNotice`.

## The syncing indicator

"Syncing…" says that newer changes may still arrive (`docs/spec.md`, "Showing that changes may still
arrive"). `lib/catchUp.ts` knows it from the streams' own requests, which `lib/shapeFetch.ts` passes
through it, and from when their rows are on screen (`Stream.shown` in `lib/shapeLog.ts`):

- Electric's client asks without `live` until a stream has everything, and once more on a return
  from the background: the stream is behind until an answer says `electric-up-to-date`. Requests with
  `live`, and the changes they bring, do not count.
- After a lost connection it asks with `live`, which the server answers at once if it has a change and
  holds if not. Four seconds of silence once the server can be reached count as "nothing new". A table that
  had itself failed is mostly asked for without `live` first (ADR 0002), and that answer says at once how far
  it is.
- Tables that a proxy had refused are asked for without `live` at first, and "Offline" ends with their answers
  (ADR 0003). So those have no silence to wait for, and "Syncing…" does not follow for them.
- A held request whose connection died unnoticed looks like one that waits. Electric calls it off
  after 45 seconds, and only then does the stream count as unsure.
- The silence ends when an answer's headers arrive (`downloading`, from `compatibleShapeFetch`), so
  one that is slow to download still counts as on its way.
- A shape that the server lacks is not waited for (`leaveOut`).
- A start goes on from the device's rows, and a collection takes a snapshot instead when some have moved
  out (`docs/rules/sync.md`). It is behind until the snapshot is on screen. Parts of an answer that
  Electric still asks for on behalf of the ended stream do not count (`follow`).

`SyncIndicator/SyncingPill.tsx` draws it, in `DrawerHost` on a phone and above the rail's foot in
`AppShell`, and `SyncingAnnouncement` tells screen readers. The other states are `SyncIndicator`'s and
`RailSyncNotice`'s, which are a `role="status"`; the pill is not. Boards have a `catchingUp` of their own
(`Board/boundary.ts`), which follows the collections' first load only. Tests: `lib/catchUp.test.ts`,
`e2e/syncing-indicator.spec.ts`.

## The phone switcher

The phone switcher reads the same way: account, workspace and quiet mode in one group
(`data-switcher-context`), Activity and All projects as a pair of tiles, then the projects under
their count and New project, and the footer.

## The drawer and pulls on a board

On a phone the shell also owns the one drawer (`Drawer/DrawerHost.tsx`, ADR 0009), which stays
mounted as screens change: each board, the dependency graph and settings hand it their dock, pages
and move target with `useDrawerSlot`, and management forms lend it pages through
`ManagementSurface`.

On a phone the title, or a pull down from the top of a board, opens the shell's project switcher
as a drawer page (`AppShell/ProjectSwitcher.tsx`, `AppShell/SwitcherPull.tsx`); on a board its
footer opens `BoardSettingsControls` as one of its own views.

A swipe up from a project board's columns, begun where they already rest at their end, raises the
backlog drawer through the drawer's `lift` (`Board/backlogPull.ts`, `Drawer/lift.ts`), following
the finger as its dock does. A pull left on the last column, from rest and clear of the right
edge's back gesture, opens the Closed page (`Board/closedPull.ts`), with the closed count peeking
in as its cue (`ClosedPeek`). All three pulls claim touches by the rules in `Board/boardPull.ts`
(`useBoardPull`, `claims`), and the two that open something share its damped, arming cue
(`createPullCue`, `followPull`).

## Page motion and scroll bounce

Page changes animate through the router's view transitions (`lib/pageTransition.ts`, ADR 0013):
boards cross-fade, ordered pages slide, and content enters once per document with `useEntryMotion`
(`lib/entryMotion.ts`), except that a board switched to settles its content in on every visit.

Each route's code loads when it is first opened. The router reloads the page once when that code
is missing, as it is after an update. Our patch of it (`patches/@tanstack__react-router`) holds
that reload back for 10 seconds when the page began to leave meanwhile: Firefox cancels the
request then, and a reload would cancel the leaving (`lib/lazyRoute.test.tsx`,
`e2e/leave-page.spec.ts`).

A fling into the top or bottom of the page or any vertical scroller bounces off it, as in Catch
(`lib/scrollBounce.ts`, watched from `routes/_app.tsx`): the page column moves by `top`
(`pageBounceY`), never a transform, so fixed docks and glass stay put, and a scroller's children
move by composited WAAPI. It waits for the finger to lift and for a held, dragged or carried card,
and stays still with reduced motion and while the scroller changes height (the keyboard opening).

## Keyboard shortcuts

Keyboard shortcuts live in `lib/shortcuts.ts`: their definitions and default chords, the device's
overrides (local storage) and one window listener. A component runs one with `useShortcut(id,
handler)`; plain keys never run while typing or while a dialog, menu or list has the keys, and a
handler returning false leaves the key to the page. `Hint`, `IconButton` and `DockControl` take a
`shortcut` to show its keycaps (`components/KeyboardShortcuts/Keys.tsx`); the shell hosts the `?`
list (`ShortcutsHelp`), and `/settings/shortcuts` rebinds them. Escape, Enter, Space and the card
arrows stay in their components and are listed as built in.

## Settings and trash

Settings (`/settings/*`) and project settings (`/w/:workspaceId/p/:projectId/settings`, with
project trash beside it at `/trash`) share Catch's `SettingsLayout`: pages listed beside the open
one on wide screens, and a dock page picker on phones (`useDrawerSlot`). Workspace trash is
`/w/:workspaceId/trash`. Settings and trash forms use `ManagementSurface`, a page lent to the
shell's drawer on phones and centred dialogs on desktop; project appearance is edited in place on
project settings' General page.

The workspace's page in the Settings hub is `/w/:workspaceId/settings`
(`components/WorkspaceSettings`). It and project settings' General page edit the layered AI
workflow instructions (`components/WorkflowInstructions`, shown with the server's
`workflowInstructions` capability).

## Ordering projects and workspaces

Workspace settings also order the workspace's projects and the user's workspaces
(`components/ReorderList`, handles that drag by touch or step with the arrow keys) and delete the
workspace for good behind a typed-name confirmation; `ShellState.deleteWorkspace` deletes it and
leaves for the next workspace or `/`. A mouse drags projects in the desktop rail and workspaces in
its menu (`AppShell/RailReorder.tsx`, after a `RAIL_HOLD_MS` press held within
`RAIL_DRAG_THRESHOLD`, swallowing the release's click), and project menus offer Move up/down. Each
list holds its dragged order until the write lands (`useHeldOrder` in `lib/reorder.ts`). A deleted
workspace leaves Electric's shapes as a tagged `move-out`, not a delete, which `shapeRows` in
`e2e/helpers.ts` applies.

## Project icons

A project's icon can be an uploaded image (ADR 0019): `projects.icon` names it as `custom:<hash>`
and the image syncs whole as `project_icons` (`projectIconsCollection`), which
`ProjectIconsProvider` (in `routes/_app.tsx`) hands every `ProjectIcon` by hash. Project settings
uploads it through the icon picker (`ProjectIconPicker/ProjectIconUpload.tsx`; the device draws a
small square in `lib/projectIconImage.ts`, `lib/projectIcons.ts` sends it to `PUT
/api/projects/:id/icon`, online only). The server checks the bytes (`inspectProjectIcon` in
`@throw/shared`), and a bundled icon or none deletes the image.

## Accounts and sign-in

Server admins manage every account and the signup invites at `/settings/admin/users` (ADR 0018):
`components/UserManagement` (roles, password resets and deletion, each confirmed in a
`ManagementSurface`) and `components/UserInvites`, through `lib/admin.ts`. The sign-in page reads
an invite link's `#invite=` fragment, or a pasted link, and sends it in `X-Throw-Invite`.

Several accounts can be signed in on one device (ADR 0016): `lib/auth.ts` keeps the list, the
tab's account (`sessionStorage`) and the `/u/<n>` address prefix the router strips and adds
(`routerRewrite`); `lib/accounts.ts` switches (a full load) and signs one account out, and
`lib/signOutMark.ts` is how the tabs know of that. `AccountSwitcher/SignOutQuestion` is what both dialogs
ask, and ask again if there are more unsent changes once it is confirmed. The desktop
rail, phone project switcher and Account settings share the account list in
`components/AccountSwitcher`. Swiping the rail or phone avatar cycles through accounts.
