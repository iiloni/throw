# Activity: where the code is

A map of notifications, their pushes, the Activity page and its sidebar. [The index](README.md)
says how paths are shortened.

Behavior: `docs/spec.md`, "Activity notifications". Decision: ADR 0023.

## Notifications

Activity notifications (ADR 0023, THR-264) sync as `notifications` behind the same-named protocol
1 capability. The server's `notifications/write.ts` folds external task and comment events into
one `task_notifications` row per member and task, including an owner's own agents and GitHub
status moves. `routes/notifications.ts` handles settings, project mutes and monotonic reads
(optionally advancing comment reads). The hourly pruner drops only rows still read after 30 days.

On the web (THR-265) `notificationsCollection` syncs them behind the capability
(`notificationsShapeFetch`), and `lib/notificationsState.ts` holds the unread rule (`isUnread`),
counts and the reads: `markNotificationRead` and `markAllNotificationsRead` go through the outbox
to `POST /api/notifications/read` (a catch-up travels as the write's `notificationCatchUp`
cutoff), and with `markCommentsReadOnNotificationRead` on also read the task's comments here
(`commentsSeen`, `comment-reads`), which the server then writes itself. A catch-up's default
cutoff is the newest event the device has received (a server time, never the device clock).

`TaskDetails` calls `useAutoClearNotification` for the board's open task only, so opening a task
on either board reads it and a screen left under another reads nothing.

`lib/notificationSettings.ts` caches the settings and project mutes per server and account
(refreshed at launch and on return by `watchNotificationSettings`, cleared on sign-out) and sends
changes online; Settings → Notifications shows them (`NotificationSettings/ActivitySettings.tsx`).

## Web Push

Activity Web Push (THR-268) follows the account's `pushMode` (`pushesActivity` in
`@throw/shared`): `notifyTask` queues each push as a `NOTIFY` that only a commit delivers
(`queueActivityPushes` in `notifications/push.ts`), and `startActivityPush` gathers bursts and
sends them through `notifyUser`, outside any transaction. `sw.ts` shows them under a per-reader,
per-task tag, and a tap opens the task in that account at the comment (`lib/commentFocus.ts`). A
burst over `BURST_LIMIT` tasks folds the rest into one push with no task, whose tap only opens the
app.

## The Activity page

The workspace's Activity page (`/w/:workspaceId/activity`, `components/Activity`, THR-267) has two
tabs in its search params with its filters (`tab`, `project`, `actor`, `kind`): Unread, unread
rows from `unreadIn` worded by `Activity/summary.ts`, with Mark read, Mark all read (scoped to the
project filter) and Mute project (`muteProject`, with Undo); and All, `useActivityFeed` by day.

Both draw cards (THR-289, `Activity/ActivityCard.tsx`, after the quiet mode queue's tiles): a
task's key and title, then each change on its own line in History wording and each comment quoted,
signed once at the card's foot with when (`Byline`; an agent by its own name, never its token's).
For a mouse, Unread's Mark read and menu are a glass pill fading in over the head's end on hover
or keyboard focus, so the title runs to the card's end; a touch screen always shows them. Unread's
tell what others did since the task was read (`unreadActivity`), with `summary.ts`'s line standing
in until the device holds them.

How rows gather is a device preference (THR-292, `useActivityGrouping`, `throw-activity-grouping`,
the Group control on the page, its phone Filters and the sidebar): by time, the default, one
hand's run on a task within `FOLD_WINDOW_MS` of its first row is a card (`foldActivity`; Unread's
through `unreadCards`, several to a task, which `steadyKeys` in `UnreadList` keeps the same card
when a task's summary gives way to its rows); by task, a task's rows of a day (`groupByTask`), or
all its unread ones, are one card whose lines name each hand where it changes (`LineActor`).

## How a read card leaves

Unread cards leave by `Activity/leaving.ts`: a read plans its task's exit before the outbox write
(`readRow`, `readAll`), and each `UnreadItem` slides off and folds by painted frames
(`leaveSteps`, `animateSteady`), staggered from the top for Mark all read, while a list emptied
says it is caught up only once they have gone. The open task's cards stay, read, until another
opens or it closes; on a phone they wait for the task screen to settle back
(`useTaskSurfaceShown`).

A phone's task screen grows out of a card and lands back in it as a board card's screen does,
wearing a still copy of the card (`blendFace`) for its face and turning from the task's tint to
the card's fill as it shrinks (`data-task-origin` with `data-task-blend`, `TaskRect.blend` in
`Board/taskTransition.ts`). Once read, a kept task's cards keep telling what they told
(`heldActivity`), so the card it left is the card it lands in.

A touch swipes a card sideways to read it (`Activity/SwipeRead.tsx`, after Catch's
`SwipeArchiveCard`: a check pulled out from behind it arms past `RELEASE_DISTANCE` with a haptic,
claiming the touch by `claims` and never from within `BACK_EDGE` of either side); a mouse keeps
Mark read.

## Opening tasks from Activity

Unread shows only behind the `notifications` capability; All works offline. The page is a board
boundary without columns: it hands the store the workspace's tasks under `activity:<workspaceId>`
(`useWorkspaceTaskContent` and `BoardTaskProviders` in `Board/workspaceTasks.tsx`, shared with the
workspace board), so a row opens the board's own `OpenTaskPane` beside the list on a desktop and a
`TaskScreen` on a phone, `?task=` keeps Back on Activity, and `TaskDetails`' auto-clear reads it.
`TaskContent.host` names Back (`Back to Activity`) and adds Show on board.

## Ways in

The page's entries are the rail's Activity row (a jade dot shut, a count open), the phone
switcher's Activity tile beside All projects (with the count), a jade dot on the phone title's
chevron (quiet mode's mark keeps the icon's corner), and the palette's Go to (`matchesPlace`); on
a phone the dock holds Unread / All and a Filters page. A pull down from the page's top opens the
switcher, as on a board, and page transitions treat it as a board (`pageAt`).

## The Activity sidebar

On a desktop whose page beside the rail is at least `ACTIVITY_SIDEBAR_MIN` wide, the rail's
Activity row is instead a toggle (`aria-expanded`) for the Activity sidebar (THR-280,
`Activity/ActivitySidebar.tsx`, state in `Activity/sidebarState.ts`): one shell-level column
between the rail and `data-page-column`, so it stays open across boards, the graph and settings.

The sidebar is the board's docked search's width and `--search-surface`, joined to the rail's row
by the `sidebar-rail-connected` fillets search uses, and the two take turns in one column:
`openActivitySidebar` collapses search (keeping its query) and the shell shuts the sidebar when
search opens, both in place (`takeSidebarHandoff`), so only the content changes. Search docks by
the board's frame with Activity's drawn column (`activityColumn`) counted in (`searchDocks`,
`dockedFrameWidth`), so it stays docked through the swap.

Otherwise the sidebar springs by painted frames (`springs.pane`) and sets `sidebarSlide`, so
boards beside it lay out once; during page transitions it is named `activity-sidebar` while open
and stays live beside the rail, and `measurePageInset` clips the page at its edge. Open full page
grows it into the page through the `expand` view transition (ADR 0013) and hands its tab and
filters (`activitySidebarView`) to `/activity` in the address.

The sidebar's rows are `UnreadList` and `ActivityFeed` with `compact` (narrower cards), under one
Filters menu beside the tabs for its filters and grouping (`FiltersMenu`, ending with Clear
filters while any narrows), and a row opens its task in the board in view when it is there
(`update({ openTaskId })`) or on its own board through `shell.openTask`, the sidebar staying open.
Escape closes it and gives focus back to the rail. Narrower windows, phones and the page itself
keep the rail's link to `/w/:workspaceId/activity`, where the sidebar shuts.
