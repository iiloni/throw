# Throw — agent guide

Throw is a self-hosted, offline-first project management app. It is a companion to
[Catch](https://github.com/iiloni/catch) (notes): the same design language and stack, with
its own repository, server, accounts and data. It ships as a web app (installable PWA) and
a Capacitor Android app from the same code.

Read `docs/spec.md` before building a feature: it says what the product is and what is out
of scope. Read `docs/decisions/` before changing architecture. If a decision or the spec no
longer holds, update it in the same change rather than working around it.

The repository has the stack end to end (auth, sync, the outbox, local persistence), the
task model (workspaces, projects, statuses, tasks and subtasks, with keys, numbers, the trash
and ADR 0005's conflict rule; see `docs/data-model.md`), and the responsive app shell. The
shell owns workspace and project management, a desktop navigation rail and remembered
navigation. The rail springs its width by painted frames (`useNavRail` in `lib/navRail.ts`):
its labels, badges, project menus and lockup are laid out for the open rail, clipped, and
faded by how open it is (`--rail-open`, `rail-label` / `rail-shut` in `styles.css`), never
swapped mid-spring, and while it moves `railSlide` hands boards their resting width once
(`useWidth`, which reads `pageSlide`: the rail's slide and the Activity sidebar's `sidebarSlide`). The rail reads in three groups (THR-269): the workspace's places (Search,
Activity, All projects and, on a board, Dependency graph) in a `Workspace` nav that never
scrolls; the `Projects` nav under its `RailHeading` (a label open, a short rule shut), the only
part that scrolls; and a foot under a hairline (sync, Quiet mode, Settings, the account, the
toggle). Project rows are `tall` (48 px, for their app icons); the rest are 44 px. The phone
switcher reads the same way: account, workspace and quiet mode in one group
(`data-switcher-context`), Activity and All projects as a pair of tiles, then the projects under
their count and New project, and the footer. On a phone the shell also owns the one drawer (`Drawer/DrawerHost.tsx`, ADR 0009),
which stays mounted as screens change: each board, the dependency graph and settings hand it
their dock, pages and move target with `useDrawerSlot`, and management forms lend it pages
through `ManagementSurface`. On a phone the title, or a pull down from
the top of a board, opens the shell's project switcher as a drawer page
(`AppShell/ProjectSwitcher.tsx`, `AppShell/SwitcherPull.tsx`); on a board its footer opens
`BoardSettingsControls` as one of its own views. A swipe up from a project board's columns,
begun where they already rest at their end, raises the backlog drawer through the drawer's
`lift` (`Board/backlogPull.ts`, `Drawer/lift.ts`), following the finger as its dock does. A
pull left on the last column, from rest and clear of the right edge's back gesture, opens the
Closed page (`Board/closedPull.ts`), with the closed count peeking in as its cue (`ClosedPeek`).
All three pulls claim touches by the rules in `Board/boardPull.ts` (`useBoardPull`, `claims`),
and the two that open something share its damped, arming cue (`createPullCue`, `followPull`). Page changes animate through the router's
view transitions (`lib/pageTransition.ts`, ADR 0013): boards cross-fade, ordered pages
slide, and content enters once per document with `useEntryMotion` (`lib/entryMotion.ts`),
except that a board switched to settles its content in on every visit.
A fling into the top or bottom of the page or any vertical scroller bounces off it, as in
Catch (`lib/scrollBounce.ts`, watched from `routes/_app.tsx`): the page column moves by `top`
(`pageBounceY`), never a transform, so fixed docks and glass stay put, and a scroller's
children move by composited WAAPI. It waits for the finger to lift and for a held, dragged or
carried card, and stays still with reduced motion.
Its project board uses the shared Board
components on synced tasks and statuses, and the cross-project board
(`Board/WorkspaceBoard.tsx`) adapts every project of the workspace into one virtual project
(`workspaceBoardData` in `Board/selection.ts`; a task's own project comes from `projectOf`)
whose columns mirror the shown projects' statuses (`workspaceLanes` in `Board/model.ts`): a
category whose statuses match by normalized name across them is a lane per status
(`lane:<category>:<name>`, `laneOf`), and one that differs is a single `category:<category>`
column. A column's id is its drop target and fold key, and `statusColumn` finds a status's
column for the scope; a drop sends each card to its own project's status of a lane's name, or
its default in the category (`resolveSend`, `laneStatus`). When every category is lanes,
`alignedBoard` hands the store a board whose statuses (and tasks' and members' statuses) are the
lane ids, which the boundary draws with the project board's `DesktopBoard` / `PhoneBoard`
(`isAligned`); `alignedWrites` in `Board/boundary.ts` turns lane ids back into each task's own
status (`ownStatusId`). A scope change that swaps the two layouts cross-fades through a `layout`
view transition (`crossFadeLayout` in `lib/pageTransition.ts`, started from `Board/state.ts`). Its Projects
filter is `BoardFilter.projectIds`, kept per workspace on the device by `Board/state.ts`
(`throw-board-projects:<board id>`), and only the chosen projects' statuses are mirrored.
Task actions live in `apps/web/src/lib/tasks.ts` and `statuses.ts`. The task pane edits
fields and text-only BlockNote descriptions (a touch screen formats from Catch's
`FormattingBar` in the dock, through `DescriptionEditor/editorControls.ts`), keeps
recoverable description drafts, and
opens subtasks through the board's existing `openTaskId`. Catch's floating undo/redo
(`components/HistoryToolbar`, from the description's `editorControls`) sits beside Back in the
desktop header and above the dock on a phone. `components/ScrollToBottom` offers a jump to a
long task's end while it is `END_FAR` out of view: above the dock on a phone, and in the corner
of the desktop card and of the workspace's activity pane (THR-283), whose jump holds the thread
at its end again. It steps frame by frame toward the end as it stands, so content growing under
it never leaves it short (`scrollToward`). A comment just posted is brought into full view the
same way, in whichever scroller holds the thread, from below it or beside it (`revealPosted` in
`TaskTimeline.tsx`, THR-300): it aims at where the card and the prompt come to rest, so the
thread travels once and never steps back, keeps the composer's room until its swap takes it
over and turns the scroller's anchoring off meanwhile, so nothing above drops, and follows the
card taking its editor and the dock and keyboard going until the view holds still. On a phone both step aside while a drawer page covers the screen's
foot. A phone task scrolls the full screen height under its floating Back and
trash toolbars, and Catch's `page-top-blur` / `page-bottom-blur` scrims blur its edges while
there is more that way (`useScrollEdges`). Its real content is supplied by
`TaskContentContext` at the project-board boundary; the prototype keeps its mock content.
On a phone the same boundary hands the shell's drawer the open task's dock and pickers
(`TaskDetails/TaskControls.tsx`); the desktop pane docks them below the task's card, as
Catch's split view does (`TaskDrawer`). A desktop pane at least 620 px wide moves the task's
tags and subtasks to a side column beside the card while it has any (ADR 0012,
`TaskDetails/TaskColumn.tsx`); its web link previews join it there.
Beside Back, Catch's expand button (and `F`) grows the desktop pane over the whole board, which
stays mounted, inert and laid out for the split beneath (`BoardUnderPane`, `OpenTaskPaneFrame`),
so collapsing never re-lays it out or starts a `LayoutMorph`. A pane 1200 px wide or more (an
expanded one on most monitors) is a workspace: comments and history move to their own scrolling
activity pane beyond the column (opening Comments at their latest, THR-282), the card keeps an 840 px measure and the whole task stands
centred past that (`useTaskWorkspace`, ADR 0012). There the composer's toggle (or `Mod+Shift+F`,
`commentBeside`) writes the comment in a pane of its own beyond the thread (THR-254): the column
steps aside, the card narrows (to `REPLY_CARD_MIN`) once the workspace has grown into its margin
(`sideReplyLayout`), and the comment answered is marked and kept in view in the thread. The
choice is a device preference (`throw-comment-beside`); the draft and reply move between the two
places through `lib/commentDrafts.ts`.
When the board beside an open desktop pane would rest narrower than `COMPACT_BELOW` (an
unfolded foldable or a narrow window), both desktop boards take a phone's layout in that half
(`Board/CompactSplitBoard.tsx`): columns page one at a time under the `FlowTrack` (the pager is
`useColumnPager`, shared with `PhoneBoard`), and the project board's backlog and closed rails
become views under a switch in a Catch-style dock at the half's foot. It slides away as a list
scrolls down and back as it scrolls up (`useDockScroll`), and a held card's status targets take
its face. `useBoardHandoff`
carries the column in view and list scrolls between the two layouts, and `LayoutMorph` morphs
from one to the other: copies of the cards on screen fly to their new places, rails and the dock
slide off or in at their edges, and only the surfaces behind the cards fade; the new headers wait
for the old ones to go, and each landed card fades from its copy into itself. Each copy keeps a
`clip-path` turning from what cut its card off where it stood (its list's scroll, a sticky rail)
to what cuts it off where it lands, so a part-scrolled card never draws over a header or `FlowTrack`,
and a mask carrying its list's edge fade (`[data-edges]`, `[data-seam]`) across with it. Each layout takes its
resting width at once, clipped by the half while the pane slides (`useWidening` for the full one),
and the board stops following the row's width meanwhile (`useWidth`'s `hold`). The pane's slide
steps by painted frames, so mounting a layout costs no motion, and the pane holds BlockNote back
until it has opened, as the phone's task screen does. Read-only text (a thread's comments) then
takes its editor one painted frame at a time, text in view first and the rest when the page is
idle, showing its `DescriptionPreview` until then (`useEditorTurn` in
`DescriptionEditor/editorTurns.ts`, THR-284). The compact layout opens on the open task's
own view and column, and draws each other view the first time it is shown.
Columns that run on past either end of a desktop board fade out there (`[data-side-fade]` in
`styles.css`, shown by `ScrollArea`'s `sides` marks on the `[data-seam]` scroller): page-coloured
scrims, not a mask, at the board's start on the left, and on the right at an open pane's seam or
the window's edge (`SeamFades`). A sticky rail carries its own at its inner edge, so the fade
moves with it as laid out and nothing restyles the scroller per frame (THR-244). The boards'
sideways viewports take no touch layer (`ScrollAreaViewport`'s `sideways`).

Activity notifications (ADR 0023, THR-264) sync as `notifications` behind the same-named
protocol 1 capability. The server's `notifications/write.ts` folds external task and comment
events into one `task_notifications` row per member and task, including an owner's own agents
and GitHub status moves. `routes/notifications.ts` handles settings, project mutes and monotonic
reads (optionally advancing comment reads). The hourly pruner drops only rows still read after
30 days. On the web (THR-265) `notificationsCollection` syncs them behind the capability
(`notificationsShapeFetch`), and `lib/notificationsState.ts` holds the unread rule
(`isUnread`), counts and the reads: `markNotificationRead` and `markAllNotificationsRead` go
through the outbox to `POST /api/notifications/read` (a catch-up travels as the write's
`notificationCatchUp` cutoff), and with `markCommentsReadOnNotificationRead` on also read the
task's comments here (`commentsSeen`, `comment-reads`), which the server then writes itself.
A catch-up's default cutoff is the newest event the device has received (a server time, never
the device clock). `TaskDetails` calls `useAutoClearNotification` for the board's open task only,
so opening a task on either board reads it and a screen left under another reads nothing.
`lib/notificationSettings.ts` caches the settings and project mutes per server and account
(refreshed at launch and on return by `watchNotificationSettings`, cleared on sign-out) and
sends changes online; Settings → Notifications shows them (`NotificationSettings/ActivitySettings.tsx`).
Activity Web Push (THR-268) follows the account's `pushMode` (`pushesActivity` in
`@throw/shared`): `notifyTask` queues each push as a `NOTIFY` that only a commit delivers
(`queueActivityPushes` in `notifications/push.ts`), and `startActivityPush` gathers bursts and sends
them through `notifyUser`, outside any transaction. `sw.ts` shows them under a per-reader, per-task
tag, and a tap opens the task in that account at the comment (`lib/commentFocus.ts`). A burst over
`BURST_LIMIT` tasks folds the rest into one push with no task, whose tap only opens the app.
The workspace's Activity page (`/w/:workspaceId/activity`, `components/Activity`, THR-267) has
two tabs in its search params with its filters (`tab`, `project`, `actor`, `kind`): Unread, unread
rows from `unreadIn` worded by `Activity/summary.ts`, with Mark read, Mark all read (scoped to
the project filter) and Mute project (`muteProject`, with Undo); and All, `useActivityFeed` by day.
Both draw cards (THR-289, `Activity/ActivityCard.tsx`, after the quiet mode queue's tiles): a task's
key and title, then each change on its own line in History wording and each comment quoted, signed
once at the card's foot with when (`Byline`; an agent by its own name, never its token's). For a
mouse, Unread's Mark read and menu are a glass pill fading in over the head's end on hover or
keyboard focus, so the title runs to the card's end; a touch screen always shows them. Unread's tell what others did since the task was read
(`unreadActivity`), with `summary.ts`'s line standing in until the device holds them. How rows
gather is a device preference (THR-292, `useActivityGrouping`, `throw-activity-grouping`, the Group
control on the page, its phone Filters and the sidebar): by time, the default, one hand's run on a
task within `FOLD_WINDOW_MS` of its first row is a card (`foldActivity`; Unread's through
`unreadCards`, several to a task, which `steadyKeys` in `UnreadList` keeps the same card when a
task's summary gives way to its rows); by task, a task's rows of a day (`groupByTask`), or all its
unread ones, are one card whose lines name each hand where it changes (`LineActor`). Unread cards
leave by `Activity/leaving.ts`: a read plans its task's exit before the outbox write
(`readRow`, `readAll`), and each `UnreadItem` slides off and folds by painted frames
(`leaveSteps`, `animateSteady`), staggered from the top for Mark all read, while a list emptied
says it is caught up only once they have gone. The open task's cards stay, read, until another
opens or it closes; on a phone they wait for the task screen to settle back (`useTaskSurfaceShown`). A phone's task screen grows out of a card and lands back in it as a board card's screen does, wearing a still copy of the card (`blendFace`) for its face and turning from the task's tint to the card's fill as it shrinks (`data-task-origin` with `data-task-blend`, `TaskRect.blend` in `Board/taskTransition.ts`). Once read, a kept task's cards keep telling what they told (`heldActivity`), so the card it left is the card it lands in.
A touch swipes a card sideways to read it (`Activity/SwipeRead.tsx`, after Catch's
`SwipeArchiveCard`: a check pulled out from behind it arms past `RELEASE_DISTANCE` with a haptic,
claiming the touch by `claims` and never from within `BACK_EDGE` of either side); a mouse keeps Mark read.
Unread shows only behind the `notifications` capability; All works offline. The page is a board
boundary without columns: it hands the store the workspace's tasks under `activity:<workspaceId>`
(`useWorkspaceTaskContent` and `BoardTaskProviders` in `Board/workspaceTasks.tsx`, shared with the
workspace board), so a row opens the board's own `OpenTaskPane` beside the list on a desktop and a
`TaskScreen` on a phone, `?task=` keeps Back on Activity, and `TaskDetails`' auto-clear reads it.
`TaskContent.host` names Back (`Back to Activity`) and adds Show on board. Its entries are the rail's
Activity row (a jade dot shut, a count open), the phone switcher's Activity tile beside All
projects (with the count), a jade dot on the phone title's chevron (quiet mode's mark keeps the
icon's corner), and the palette's Go to (`matchesPlace`); on a phone the
dock holds Unread / All and a Filters page. A pull down from its top opens the switcher, as on a board, and page transitions treat it as a board (`pageAt`).
On a desktop whose page beside the rail is at least `ACTIVITY_SIDEBAR_MIN` wide, the rail's Activity
row is instead a toggle (`aria-expanded`) for the Activity sidebar (THR-280,
`Activity/ActivitySidebar.tsx`, state in `Activity/sidebarState.ts`): one shell-level column
between the rail and `data-page-column`, so it stays open across boards, the graph and settings.
It is the board's docked search's width and `--search-surface`, joined to the rail's row by the
`sidebar-rail-connected` fillets search uses, and the two take turns in one column:
`openActivitySidebar` collapses search (keeping its query) and the shell shuts the sidebar when
search opens, both in place (`takeSidebarHandoff`), so only the content changes. Search docks by
the board's frame with Activity's drawn column (`activityColumn`) counted in (`searchDocks`,
`dockedFrameWidth`), so it stays docked through the swap. Otherwise it springs by painted frames
(`springs.pane`) and sets `sidebarSlide`, so boards beside it lay out once; during page
transitions it is named `activity-sidebar` while open and stays live beside the rail, and
`measurePageInset` clips the page at its edge. Open full page grows it into the page through the
`expand` view transition (ADR 0013) and hands its tab and filters (`activitySidebarView`) to
`/activity` in the address. Its rows are `UnreadList` and
`ActivityFeed` with `compact` (narrower cards), under one Filters menu beside the tabs for its
filters and grouping (`FiltersMenu`, ending with Clear filters while any narrows), and a row opens its task in the board in view when it is there
(`update({ openTaskId })`) or on its own board through `shell.openTask`, the sidebar staying open.
Escape closes it and gives focus back to the rail. Narrower windows, phones and the page itself
keep the rail's link to `/w/:workspaceId/activity`, where the sidebar shuts.

Personal time reminders (ADR 0021) sync as `reminders` behind the `reminders` capability.
The key is user and task. A workspace-membership FK removes a departing member’s reminders.
The shared recurrence and Android alarm schedule are in `packages/shared/src/reminders.ts`.
The server’s `reminders/scheduler.ts` advances eligible rows before sending encrypted Web Push
through `push/webPush.ts`. Settings, subscriptions, VAPID keys and the derived fire instant
stay on the server. On the web (THR-222) `remindersCollection` syncs them behind the capability
and `lib/reminders.ts` sets, snoozes and clears them through the outbox. The task dock's bell opens
`ReminderPanel` (Catch's, with `DatePicker`, `TimePicker` and `TimeZonePicker`) as a `TaskPanel`,
`ReminderChip` sits under the title, and cards show a bell from `TaskRemindersContext`
(`Board/reminders.ts`). Settings → Notifications (`components/NotificationSettings`) turns Web Push on
per browser (`lib/push.ts`, which also unsubscribes on sign-out) and syncs the snooze length and
quick times (`lib/snooze.ts`, `lib/reminderSettings.ts`, which reports the device's zone). Settings →
General picks the clock (`lib/clock.ts`). `sw.ts` shows pushes and opens the task on a click
(`lib/notifications.ts`, `lib/reminderNotifications.ts`); a push wears the app icon chosen in
Settings → General, which `useApplyAppIcon` keeps in the Cache API for the worker
(`rememberNotificationIcon`). Native reminders tint Throw's mark with the chosen icon's accent
(`AppIcons.selectedIndex`); a shade that shows app icons draws the APK's manifest icon, which is
Stable's on stable and preview builds (as in Catch) and Dev's on dev. On Android (THR-223), `lib/nativeReminders.ts` hands
`ReminderAlarms` sixteen wall times per reminder after local hydration. `ReminderReceiver` rings
offline, reschedules after boot and handles Snooze and Done (dismiss this occurrence).
`ReminderRefreshService` refreshes the active account hourly. The outbox or the job's
`PUT /api/reminders/:taskId/snooze` settles a pending snooze. Account changes clear native
alarms and the token.

Outbound webhooks (ADR 0015) are server-only: `apps/server/src/webhooks` queues deliveries
in the write's transaction, checks receivers against its SSRF policy and sends them from a
worker; Settings manages them at `/settings/webhooks`. A webhook's quiet window is a
debounce over the whole webhook: any change it follows, comments included, pushes back all
its waiting deliveries. Within it, a task's or project's changes fold into one delivery that
sends only their net effect (`webhooks/fold.ts`). A description being typed, still a draft,
pushes back the pending, unattempted deliveries of the quiet webhooks that follow its task
(`lib/typingHeartbeat.ts` → `POST /api/tasks/:id/typing`, `extendWaiting`); it queues nothing
and leaves held deliveries and retries alone.
A webhook can follow one of its owner's agents' `@mentions` alone (`webhooks.mention_agent_id`,
THR-216; Settings' Agent field behind the list's `mentionTargets`): `followsChange` sends it
only comments that newly mention the agent (`mentionedAgentIds`, from `newlyMentioned` in
`lib/commentWrites.ts`) or are new replies to the agent's comments (`repliedAgentId`, THR-251;
the payload's `comment.replyToAgentId`, which narrowing keeps), in its own project if it has one
and only where the unpaused agent reaches, never the agent's own. A merge repoints it (`mergeAgents`) and deleting the agent
deletes it. That link (THR-252, ADR 0015's agent-linked webhooks) can also follow every change
in its project with `webhooks.agent_trigger` `project_and_mentions`, OR'd in one `followsChange`
so a mention there sends once; either trigger follows only what the agent reaches unpaused
(`agentReaches`) and never its own writes, the server refuses a project outside the agent's
scope, `dropUnfollowed` drops what a retargeted webhook no longer follows and `dropUnreached`
what an agent whose projects narrowed (or that took a merge) cannot read. Settings → Webhooks
offers it in the form's Sends field once a project is chosen, as the default (behind `agentTriggers`, flagging a paused or out-of-reach agent from
the inventory's `paused` and `projectIds`), and each card in Settings → Agents lists and adds its
linked webhooks (`components/Webhooks/AgentWebhooks.tsx`, sharing `WebhookSurfaces`). MCP's `list_changes({ mentionedOnly: true })` reads only comments with
`mentionsYou` and new replies others wrote to the agent's comments (`repliesToYou`, also on
`get_task`), filtered in SQL so cursors still pass everything else.
Webhooks filter by kind of change, status and source (THR-165, ADR 0015's Filters):
`webhooks.change_types` (`WEBHOOK_CHANGE_TYPES`; a task update is each kind its activity items
are, `github` for a link's item), `status_ids` (only moves into or out of a chosen status,
THR-293) and `ignore_integration_writes` (GitHub's own writes). `followsChange` applies them to
the project's changes only, never to a linked agent's mentions and replies, and an agent's
mentions alone take none. Other kinds count in every status. A filtered webhook receives and
folds only the kinds it follows. In `webhooks/filters.ts`, `typesFor` removes `moved` when
neither endpoint is chosen. `viewOf` uses only the resulting kind filter to narrow the update,
so an excluded move takes its position with it. A quiet window keeps the first and latest
statuses of followed moves in `fold.values.statusId` to recheck the net move after each change.
Even when the net move drops out, the endpoints stay for later moves and other changes still
count. A waiting creation takes later changes and the purge whole (`completingCreation`).
A write rereads its webhooks under the quiet-window lock. Each
delivery stores its `change_types`, `task_status_ids`, `sources` and `addressed_agent_ids`, so
`dropUnfollowed` drops what narrowed filters no longer follow. Settings shows the controls behind the list's `filters`
(`components/Webhooks/WebhookFilters.tsx`, with each project's `statuses`).
Quiet mode pauses a user's webhooks in a workspace until it is turned off (`webhook_quiet_modes`,
`webhooks/quietMode.ts`, `/api/webhooks/quiet-mode`): changes fold as in a window, the worker
claims none of their deliveries, and turning it off sends what has a net change at once and
leaves `held` ones held. The rail's Quiet mode button and the phone switcher's Quiet mode toggle
(`QuietModeRow`) show it while a webhook is on or it is on (`lib/webhookQuietMode.ts`; offline
only while on, unchangeable); the phone title carries a mark. While it is on, the desktop rail's toggle previews what ending it
sends in place of its hint (`AppShell/QuietModeHoverCard.tsx`, THR-253): `useQuietModeQueue` reads
`GET /api/webhooks/quiet-mode/queued` (`webhooks/queued.ts`) each time it opens online, pending
deliveries only, grouped by webhook and task or project setup, each task told by its key and
its folds' net changes as History lines (`changeLine`, `HistoryLineText`). On a phone (THR-271)
the button at the end of the switcher's toggle, while it is on, opens the same summary as the
switcher's `queued` view, listing all the server sent; both draw it from
`AppShell/QuietModeQueue.tsx`, which never counts deliveries (a task's folded changes and each
comment are separate deliveries, which says nothing useful to a reader).
GitHub repositories connect to a workspace, one connection per repository (ADR 0017, THR-233:
`github_connections`), and any number of its projects follow each one
(`project_github_connections`); a project's status rules are its own
(`project_github_settings`), shared by every repository it follows. `routes/github.ts` declares
the workspace routes (`/api/integrations/github/workspaces/:workspaceId/connections`) and the
project's bindings, rules and older single-repository routes, and `github/connections.ts`
carries them out; the older routes act on the repository the project followed first.
Settings → GitHub (`/w/:workspaceId/github`, `components/WorkspaceGithub`, THR-234) lists the
workspace's repositories with who follows each, connects one (for the projects chosen), edits,
turns off, rotates and deletes them. Project settings' GitHub page (`components/GithubConnection`)
lists the repositories the project follows, each a `RepositorySection` (`Repository.tsx`, shared
with the workspace page) with its own History sync, follows another of the workspace's in one tap
or connects a new one apart (`NewRepositoryForm`), and stops following. Both read
`lib/githubSettings.ts` (`useGithubConnection`, `useWorkspaceGithub`), which `SettingsHub`
provides; against a server older than THR-233 the project page falls back to the older routes
and one repository (`legacy`). Forms a `ManagementSurface` draws are handed their actions as
props, since a phone draws them in the shell's drawer, outside these contexts.
`apps/server/src/github` verifies GitHub's signed webhooks at
`/api/integrations/github/webhooks/<token>`, deduplicates them by `X-GitHub-Delivery` once per
connection and hands them to `githubHandlers` in `github/dispatch.ts` once per active project
that follows the repository, in project id order (`dispatchGithubEvent`).
Its opt-in status rules (`github/statusRules.ts`) move linked tasks when a pull request or issue
changes state, in the delivery's transaction and as a board move would; the link and status
change share one history entry and one webhook (`recordGithubChange` in `github/linkData.ts`).
GitHub does not order deliveries, so a rule answers the first state-changing action a link
gets, not a change in its shown state: the link's server-only `ruleState` (`changesState`)
lets an `opened` that follows `labeled` fire and keeps a late `opened` from moving anything.
The app reads them from the project's view and saves them with `PATCH …/status-rules`
(`saveRules` in `lib/githubSettings.ts`), from the GitHub page's Status rules, shown once for all
its repositories (`GithubConnection/StatusRules.tsx`): a status menu on
desktop and the drawer's status grid (`StatusOptions`) on a phone.
A task moves between parents from its More actions (`promoteSubtask`, `nestTask` and the
`parentCandidates` picker in `TaskDetails/ParentPicker.tsx`) and, on desktop boards, by drag:
a single card held over another's middle sets `DragState.nest` (`nestAt` in `Board/drag.ts`,
checked by `canNest` in `Board/model.ts`) and drops in as a subtask, and a subtask row dragged
out of its parent's underlay (`pressSubtask`, `data-drag-root`) is promoted where it lands.
An open parent completes when its last open subtask leaves and one not in the trash is done
(`apps/server/src/lib/parentAutoComplete.ts`, in the write's own transaction, for devices, MCP,
purges and status rules). Task rows held
together are locked in id order (`lockTasksInOrder` in the server's `lib/taskWrites.ts`), before
any webhook is queued.
GitHub releases and task bindings sync as read-only collections (ADR 0017). Webhook binding
lives in `github/releaseEvents.ts`, with manual REST and MCP actions in `github/releases.ts`.
The task pane leads its GitHub links with release pills (`TaskReleases`), or Merged · unreleased
while a merged pull request waits for a shipped release; both boards filter by Unreleased or a
release through `BoardData.releases` (`boardReleases` in `lib/githubReleases.ts`, matching MCP's
`unreleased`), which the prototype leaves out to hide the Release filter.
`POST …/projects/:projectId/connections/:connectionId/backfill` (or `…/backfill` for the first
repository) imports one repository's GitHub history from before the connection into a project
(`github/backfill.ts`, ADR 0017), one run at a time per binding: links, releases and bindings, without status rules, history
entries or outbound webhooks. `github/api.ts` reads GitHub within its limits and
`github/releasePlan.ts` picks each task's earliest release. Each repository's History row on the
project's GitHub page (`GithubConnection/History.tsx`) runs it when the connection says
`canBackfill`.
Descriptions and comments draw `#KEY-N` task references as links over their plain stored
text, so Markdown and MCP keep `#KEY-N` (`lib/taskReferences.ts`; the server's
`mcp/markdown.ts` leaves `#` unescaped before one). The app route's `TaskReferencesProvider` indexes
the synced tasks (`TaskReferences/referenceIndex.ts`) and `LazyDescriptionEditor`'s `referencesFor` names
the task whose text it is; the editor decorates with `DescriptionEditor/taskReferencePlugin.ts`, offers
tasks after `#` (`DescriptionTaskMenu.tsx`) and shows `TaskReferenceCard` on desktop.
A task's linked pull requests and issues show in its Links tab or side column
(`components/TaskGithubLinks`). Link to GitHub (`GithubLinkPicker.tsx` there) is its own picker,
apart from the relation picker: it opens on the followed repositories' recently updated pull
requests and issues above the releases, filters them as you type and adds GitHub's search
(THR-175: `GET …/projects/:projectId/items` in `github/items.ts`, which reads GitHub with each
connection's token, keeps answers a minute and reports what it could not read as `gaps`;
`useGithubItems` and `githubItemQuestion` in `lib/githubLinks.ts`). It links a pasted address,
`owner/repo#123`, `repo#123` or `#123` from any repository the project follows and has on
(`useGithubRepositories`, `pastedGithubItems`), showing the item GitHub has for it, or, where
GitHub cannot say (no token, no Issues: Read, its limit, an older server's 404), each kind in
each repository, and binds the project's releases (`lib/releaseBindings.ts`), online only. The
picker and MCP's `link_github` share `addGithubLink` in `github/manualLinks.ts` (THR-298). With a
token it reads just the attached PR or issue outside the transaction, rechecks the binding under
lock and uses `writeLink` without running status rules. A repeat can refresh the snapshot quietly. Release pills, picker options and the boards'
Release filter name a release's repository only where one project's releases span several
(`releaseRepoNames` in `lib/githubReleases.ts`).
The web links in a task's description and comments preview after its GitHub links (ADR 0020):
`taskLinks` in `@throw/shared` (`links.ts`) reads them, `lib/linkPreviews.ts` pairs them with the
synced `link-previews` rows (a background collection) and leaves out pull requests and issues the
task already links, and `components/LinkPreviewCard` draws them on the site's hue
(`[data-link-tint]`). The server's `linkPreviews` worker fills rows that task and comment writes
queue (`trackLinks`), or that an open description's draft requests as it is typed
(`useRequestMissingPreviews`, `POST /api/link-previews`), fetching through the webhooks' address policy, and serves the resized
images from `/api/link-previews/assets/:hash` without a session. `LINK_PREVIEWS=false` stops
fetching; sharp is the image's one native dependency (see the Dockerfile's deploy).
Board cards show a pull request mark from `TaskPullRequestsContext` (`Board/githubLinks.ts`),
previewed on hover with a mouse.
Board cards count their comments from `TaskCommentsContext` (`Board/comments.ts`), filled in
jade while some are unread. The timeline marks a task's comments read while its Comments tab
shows them (`useMarkCommentsRead` in `lib/commentReads.ts`), in the device's own record
(`lib/commentsSeen.ts`, whose `since` is where that device began reading) and, behind the
`commentReads` capability, in the synced per-user `comment-reads` shape (`task_comment_reads`,
ADR 0022), written through the outbox to the monotonic `POST /api/comment-reads`. A task is read
up to the later of the two (`seenAt`), and a device shares its earlier record once
(`shareCommentsSeen`).
The activity log syncs to devices and comments are built (`lib/comments.ts`), with a
timeline query in `collections.ts` and the task's tabs in `TaskDetails/TaskTimeline.tsx`. The
History tab's newest-first rail is `TaskDetails/TaskHistory.tsx`, worded by `history.ts`; comment
cards, their list motion, the composer prompt and a mouse's right-click menu of a card's
actions (THR-282) are `TaskDetails/Comments.tsx`. Emoji
reactions on comments (`comment_reactions`) sync as their own collection and are toggled
with `toggleReaction`; their pills and quick-set picker are `TaskDetails/CommentReactions.tsx`
(a popover on desktop, in place on a phone), shown behind the `commentReactions` capability.
They write no history, change feed or webhooks; MCP adds and removes them with
`add_comment_reaction` / `remove_comment_reaction` and lists them on `get_task`.
A comment can reply to another on its task (`comments.reply_to_id`, cleared when that comment
goes; `addComment`'s `replyToId`, behind the `commentReplies` capability): the list stays flat,
each reply opening with a quote that jumps to its comment, and the composer's reply banner
(`TaskDetails/CommentReply.tsx`; the target is kept beside the draft in `lib/commentDrafts.ts`).
A mention keeps who it names: a link to `throw-mention:<kind>:<id>` in the body (a member's
user id, or an agent's id from `agents`, which a person's MCP tokens of one name share), shown
with their name now (`mentions.ts` in `@throw/shared`, used by both apps; `withMentionNames`).
Comments draw them with `DescriptionEditor/mentionPlugin.ts`, which also lets the editor keep
and not follow those links, and offer them after `@` (`DescriptionMentionMenu.tsx`) under
`MentionScope` (`LazyDescriptionEditor`'s `mentionsIn`), from
`GET /api/workspaces/:id/mentionables` kept per device (`lib/mentionables.ts`). MCP's
`add_comment` takes `replyToId` and links typed `@Name`s (`lib/mentionables.ts` on the
server); `get_task`, `list_changes` and comment webhooks report `replyToId` and `mentions`
(`mentionsYou` for the agent behind the calling token).
Agents are named apart from their tokens (THR-201, `docs/data-model.md` "Agent"): a token or
OAuth app picks its agent when it is made (`components/AgentPicker`, `chosenAgent` in the
server's `lib/agents.ts`), and renaming a token leaves its agent alone. Settings → Agents
(`/w/:workspaceId/agents`, `components/AgentSettings`, `routes/agents.ts`) edits each agent's
name, role, look and role instructions, pauses it (its tokens get a 403 from
`lib/mcpCredential.ts`), moves a connection and merges agents. Comments and history record
`viaAgentId`, which badges (`AgentAvatar`, `useAgent` in `lib/mentionables.ts`), reply quotes
and MCP's `agent` / `byYou` follow; `initialize` adds the agent's identity and role
instructions after the workspace's (`composeInstructions` in `mcp/instructions.ts`).
A token or app can also be shared by several agents (THR-237, ADR 0014): `mcp_tokens.agent_scope`
`selected` (`mcp_token_agents`) or `all`, with `agent_id` as an optional default. Its tools take
`asAgent`, resolved per call by `actAs` in `lib/mcpCredential.ts` (pause, tier and projects follow
the resolved agent), it lists `list_agents`, and `initialize` gives a roster
(`composeSharedInstructions`). Grants are checked and written by `checkGrant` / `writeGrant` in
`lib/agents.ts`, listed as `agentGrants` beside tokens and apps behind the `multiAgentTokens`
capability; `deleteAgent` deletes only tokens pinned to the agent. In the app (THR-238), behind
the same capability, creating a token and the OAuth consent page pick One agent, Selected or
All agents with an optional default (`AgentPicker/AgentScopePicker.tsx`, whose `grantFieldsOf`
builds the request), each token's and app's row in Settings → MCP shows an `AgentGrantBadge`
under it (`SettingsRow`'s `below`) that opens `ChangeAgents` to change them in place (the token
`PATCH`, or `PATCH /api/mcp-oauth/grants/:id`), and Settings → Agents lists `sharedConnections`
apart from pinned ones and says what deleting the agent leaves them. Reactions sync
`viaAgentId`, and `TaskDetails/CommentReactions.tsx` names and marks each reacting agent.
Each agent also has an access tier (`read_comment`, `contributor`, `full`) and a project scope
(all, or `agent_project_scopes`) (THR-215), set from its Access row in Settings → Agents behind
the `agentAccess` capability and carried on the MCP actor (`AgentGrant`). `mcp/grant.ts` maps
every tool to its tier (`TOOL_ACCESS`, checked in `server.ts`) and narrows reads and writes to
its projects (`inScope`, `reaches`), down to `list_changes`; `initialize` states the limits.
Tags have their data layer and reusable controls in `components/Tag*`, with a real-data `/prototype/tags` workshop in
development only. The board color helper is `taskTagColor` in `@throw/shared`. The task
pane picks and lists tags, and its unified Tags panel (Primary / Secondary tabs) makes new
tags through the shell's `NewTagHost` (`components/NewTag`); project settings mounts tag
management.
The tag form picks a parent with Catch's `components/SearchSelect` in place of a native
select: a popover beside the field on desktop, and a list opened in place under it on a phone,
where the form is already a drawer page (ADR 0009).
Every tag tree (pickers, tag settings, board filters) shares one device-wide set of collapsed
branches (`TagTree/useCollapsedTags.ts`); a tag search opens branches without changing it.
Task relations (blocks, duplicates, relates to) link tasks across a workspace's projects:
actions in `lib/taskRelations.ts`, the pane's list, relation picker (opened inline from the
Links tab / open side column or from the dock's More panel) and card blocked mark in
`components/TaskRelations` (cards read `Board/blockers.ts`, which the prototype leaves empty).
A parent card's subtask tab rolls up its open subtasks' blockers (`subtaskBlockers`): red while
one waits on a task outside the parent, quiet while they only wait on each other. Each blocked
subtask row has its own mark. Every mark spotlights its blockers on hover, or on a tablet hold
(`Board/useBlockerHold.ts`), keeping the parent card lit as the spotlight's `owner`.
The task pane shows comments, server history and (on narrow desktop panes and phones,
moving to the ADR 0012 side column when wide) task links under `SegmentedTabs`.
Touch screens swipe between them with `useTabSwipe`. Refused changes have a quiet task-only
notice and description recovery links. The desktop backlog and closed rails are one masonry grid at any width (`Board/Gallery.tsx`
on `lib/masonry.ts`, Catch's `NoteGrid` springs): a single column, a width their inner edge
was dragged to (`SplitHandle`, kept by `useRailWidths` in `Board/state.ts`) or a gallery across
the board. `railGeometry` and `useRailSpring` in `Board/SideZone.tsx` spring a rail only when
its state changes and track its width exactly as the row or its edge is resized.
A mouse resting on the backlog strip peeks it open over the columns (`BoardState.railPeek`,
timed by `Board/railPeek.ts`): `railGeometry` draws it at its panel width while the columns
keep the strip's room, and any click in it, its edge or `[` opens it for good.
A card's subtask list springs its own height (`useUnfold` in `Board/SubtaskUnderlay.tsx`); the
gallery measures it at its end (`settleSubtaskLists`) and moves the cards below with the same
spring from the same paint, each keeping its column while only heights change.
Board display settings are a device default (`throw-board-settings`) that each project board can
override setting by setting (THR-299, `Board/boardSettings.ts`): only its overrides are kept, under
`throw-board-settings:<project id>`, parsed field by field so a bad one drops alone. The workspace
board never overrides (`overrideTarget`), and Scrollbars stays app-wide. `useBoardSettings` reads
the board on screen's effective settings, and the store's `subtasksAsCards` follows them
(`followSubtasksAsCards`). `BoardSettingsControls` opens on This board for a project board, a reset
beside the name of each setting it sets (`ResetSetting`), beside a Default scope;
Settings → General passes `boardId={null}` and project settings' General page the project's id.
With subtasks as cards (the shown board's setting), an open parent steps aside from both boards while its subtasks stand
for it (`parentsAside` and `isCard` in `Board/model.ts`, read by `listTasks`, `countIn` and
`facetCounts`), and each subtask card's footer names its parent in a pill that opens it
(`ParentMark` in `Board/TaskCard.tsx`). Without it, an open subtask of a closed parent (and one
finished after its parent) is still a card of its own (`subtasksAlone`, THR-288), left out of
the parent's underlay; `cardIdOf` names the card a task is shown on for filters and counts.
MCP changes a parent with `update_task`'s `parentId` (`parentChangeOf` in `mcp/write.ts`).
Desktop columns on both boards fold to a strip, as Catch's deck does
(`Board/BoardColumn.tsx`, remembered per project by `useCollapsedColumns` in `Board/state.ts`).
A phone's project board reads the same folds: its pager skips folded columns, which stay as
short handles on `FlowTrack` that open them again (`phoneColumns` in `Board/PhoneBoard.tsx`).
Every segment and handle on the track carries its column's count as the filter leaves it
(`countIn`), and the column on screen folds from the end of the row naming it.
A column can also fold itself while it holds no cards (THR-291, "Auto-collapse when empty"),
set per device, board and column from its desktop menu or, in a phone's layout, from the fold
button at the end of the track's name row, which a tap grows into Open, Auto and Fold and a
hold folds at once; Open and Fold there turn it off, and Auto again folds an empty column opened
by hand (`Board/ColumnFold.tsx`, through `Folding.auto`).
`throw-board-auto-fold:<board id>` keeps
each such column's fold and whether it was empty when last seen, and a `board` subscriber in
`state.ts` (`settleAutoFolds`) folds or opens it as it empties or fills, which also ends a fold
made by hand (`setCollapsed` writes there while it is on). Empty counts every card, not what the
search or filters leave; held sync waits, so a column never folds under a drag, and a strip takes
a drop as before and opens with it, the landing copy keeping to the card's width while its column
opens (`followWidth` in `drag.ts`). A keyboard carry opens one for its focused card and folds it
again if the card moves on or is put back (`carryOpened`).
Both boards narrow in place: the board store holds a filter and a temporary sort
(`Board/filter.ts`, applied by `listTasks` and `countIn`), set from the desktop boards'
search bar (`components/BoardSearch`, docked as a sidebar on wide boards) or the phone drawer's
search; Ctrl/⌘K opens the palette only away from boards. Its Links filters read
`BoardData.relations`, which the boundaries derive with `boardRelations` (`Board/blockers.ts`)
from the cards' own blockers, so Blocked matches the blocked mark; the prototype has none and
hides them. A sorted list is `data-drop-send`:
drops there send. The Updated sort reads each task's activity log (`updatedAtByTask`).
Cards move on both boards by drag, keyboard,
phone long press and the move drawer (ADR 0008). A move that is not a drag (the task pane, a
menu, a bulk move, the keyboard carry, sync, a filter) is animated from the old layout by
`Board/rearrange.tsx`: a class component in `CardList` reads `[data-rearrange]` places in
`getSnapshotBeforeUpdate` and again after the commit, springs what changed place
(`springs.smooth`), flies a card between visible columns as a still copy, and lets one go into
its folded column or fade. A held card settles it all at once, and reduced motion skips it.
A dragged selection lands card by card (`Board/landing.ts`): behind the lead's copy, each other
card leaves the stack on a copy of its own, staggered, for its landed place (or its list's edge,
or its status's tile), while `rearrange.tsx` springs the cards around them and leaves the landing
ones alone; the real cards show once every copy is home. A selection (Ctrl/⌘/Shift click or right
click on desktop, long press on a phone) is edited together through `Board/SelectionActions.tsx`:
the desktop `SelectionBar` and the phone `MovePanel` share its controls, and the boundaries
supply the priority, size and tag panels and the trash action (`components/BulkActions`) through
`SelectionContentContext`, so the prototype only moves. On a phone the move target trades places
with the dock (the Drawer's `MoveFace`) and `MovePanel`'s views fade across on the drawer's spring;
a leaving one is inert and frozen at what it last showed. A selection made in the open backlog or
on the closed tasks' page floats at the screen's foot over that list (the Drawer's `floatMove`).
Keyboard shortcuts live in `lib/shortcuts.ts`: their definitions and default chords, the
device's overrides (local storage) and one window listener. A component runs one with
`useShortcut(id, handler)`; plain keys never run while typing or while a dialog, menu or list
has the keys, and a handler returning false leaves the key to the page. `Hint`, `IconButton`
and `DockControl` take a `shortcut` to show its keycaps (`components/KeyboardShortcuts/Keys.tsx`);
the shell hosts the `?` list (`ShortcutsHelp`), and `/settings/shortcuts` rebinds them. Escape,
Enter, Space and the card arrows stay in their components and are listed as built in.
Settings (`/settings/*`) and project settings (`/w/:workspaceId/p/:projectId/settings`,
with project trash beside it at `/trash`) share Catch's `SettingsLayout`: pages listed
beside the open one on wide screens, and a dock page picker on phones
(`useDrawerSlot`). Workspace trash is `/w/:workspaceId/trash`. Settings and trash
forms use `ManagementSurface`, a page lent to the shell's drawer on phones and centred
dialogs on desktop; project appearance is edited in place on project settings' General page.
A segmented control's chosen pill (`SegmentedChoice`, `ThemePicker`, `AppIconPicker`, board
settings) is the `segment-chosen` utility: white in light mode, lighter than its track in dark.

The workspace's page in that hub is `/w/:workspaceId/settings`
(`components/WorkspaceSettings`). It and project settings' General page edit the layered AI
workflow instructions (`components/WorkflowInstructions`, shown with the server's
`workflowInstructions` capability). MCP sends the workspace's in `initialize`
(`mcp/instructions.ts`) and `list_workspaces` and each project's in `list_projects`. Full agents
can set project instructions with `create_project` or `update_project` and edit their own role
with `update_agent_instructions` (`mcp/structure.ts`, ADR 0014, THR-281). Editing another
agent's role on a shared token or calling `update_workspace_instructions` requires access
to every project. On shared tokens `asAgent` acts and `agent` selects the target from the
same roster. Only Settings changes access.

Workspace settings also order the workspace's projects and the user's workspaces
(`components/ReorderList`, handles that drag by touch or step with the arrow keys) and delete
the workspace for good behind a typed-name confirmation; `ShellState.deleteWorkspace` deletes it
and leaves for the next workspace or `/`. A mouse drags projects in the desktop rail and
workspaces in its menu (`AppShell/RailReorder.tsx`, after a `RAIL_HOLD_MS` press held within
`RAIL_DRAG_THRESHOLD`, swallowing the release's click), and project menus offer Move up/down. Each list holds its dragged order until
the write lands (`useHeldOrder` in `lib/reorder.ts`). A deleted workspace leaves Electric's
shapes as a tagged `move-out`, not a delete, which `shapeRows` in `e2e/helpers.ts` applies.

The board's interaction was worked out in a prototype on mock data: `/prototype/board`, in
development builds only, with its components in `apps/web/src/components/Board`. It keeps
mock data and shares the components and the drag engine (`Board/drag.ts`) with the real
project board. `Board/ProjectBoard.tsx` adapts collections and task actions at the boundary;
`Board/selection.ts` selects visible rows. `Board/state.ts` holds incoming sync while a card
is held and turns drops into `moveTask` and `sendTask` calls; `Board/carry.ts` is the
keyboard carry. The collection hooks hold
their last rows through a reconnect's full snapshot (`lib/steadyRows.ts`), so the board
does not unmount while a shape reloads.

The dependency graph (`components/DependencyGraph`) is either board seen as its blocking
relations, at `view=graph` (`ShellState.showView`; the rail's Dependency graph button and the
phone switcher's footer switch, and `pageAt` cross-fades between the two; the shell reads
`view` from the rendered match, not the location, so the transition captures the view it
leaves). Its nodes, edges and controls settle in on every arrival as a board's cards do
(`useEntryMotion`, staggered by layer); nodes joining a graph on screen pop in. The boundaries
render it in place of the board, so the task pane, task screens, search and filters are the
board's own. `graphModel.ts` turns the board's data, relations and `TaskBlockersContext` into
nodes and edges (states match the cards' blocked mark), `layout.ts` is the pure layered
layout and `analysis.ts` the critical path, reachability and bottleneck counts, all unit
tested. `viewport.ts` pans and zooms by motion values; the canvas fits itself until moved.
A parent is the group its subtasks stand in (THR-191): `dependencyGraph` returns `groups`
(parent id to the subtask nodes drawn inside) and marks the parent's node with `subtasks`
(`isGroup`); `layoutGraph` lays each group's members out first, with zero-sized ports pinned to
its first and last layers for edges that leave it, then lays the groups out as sized boxes, and
`GraphCanvas` draws them as `GraphGroupFrame`s beneath the edges and cards.

A project's icon can be an uploaded image (ADR 0019): `projects.icon` names it as
`custom:<hash>` and the image syncs whole as `project_icons` (`projectIconsCollection`),
which `ProjectIconsProvider` (in `routes/_app.tsx`) hands every `ProjectIcon` by hash. Project
settings uploads it through the icon picker (`ProjectIconPicker/ProjectIconUpload.tsx`; the
device draws a small square in `lib/projectIconImage.ts`, `lib/projectIcons.ts` sends it to
`PUT /api/projects/:id/icon`, online only). The server checks the bytes
(`inspectProjectIcon` in `@throw/shared`), and a bundled icon or none deletes the image.

Server admins manage every account and the signup invites at `/settings/admin/users`
(ADR 0018): `components/UserManagement` (roles, password resets and deletion, each confirmed in a
`ManagementSurface`) and `components/UserInvites`, through `lib/admin.ts`. The sign-in page reads
an invite link's `#invite=` fragment, or a pasted link, and sends it in `X-Throw-Invite`.

MCP clients sign in through `/oauth/consent` (ADR 0014, `components/OauthConsent`), a route
outside the shell that picks the account and workspace and leaves for the client's callback
(`lib/oauthConsent.ts`). `/settings/mcp` lists Connected apps (`components/ConnectedApps`)
beside the static tokens.

Several accounts can be signed in on one device (ADR 0016): `lib/auth.ts` keeps the list,
the tab's account (`sessionStorage`) and the `/u/<n>` address prefix the router strips and
adds (`routerRewrite`); `lib/accounts.ts` switches (a full load) and signs one account out.
The desktop rail, phone project switcher and Account settings share the account list in
`components/AccountSwitcher`. Swiping the rail or phone avatar cycles through accounts.

## Layout

| Path | What lives there |
| --- | --- |
| `apps/web` | Vite + React SPA, TanStack Router (file routes in `src/routes`), TanStack DB, Tailwind v4 + shadcn/ui. Also the Capacitor config and native Android project. |
| `apps/server` | Hono API on Node. Better Auth, Drizzle (Postgres), Electric shape proxy. Serves the built web app in production. |
| `packages/shared` | Zod schemas, types and pure helpers used by both apps. Exported as TypeScript source (no build step). |
| `e2e` | Playwright tests that drive the real app against the dev database. |
| `docs/spec.md` | The product spec, with its open questions. |
| `docs/data-model.md` | The task data model: fields, server-assigned values and write rules. |
| `docs/decisions` | Short architecture decision records. |

## Commands

Development runs in Docker, one isolated stack per Git worktree (see `WORKTREES.md`).
Always go through `./scripts/dev.sh` from the checkout you are working in; it targets that
checkout's stack. Never hard-code container or project names.

- `./scripts/dev.sh up`: start this worktree's stack and print its URL. Hot reload is on.
- `./scripts/dev.sh check`: lint, typecheck, unit tests, build. **Must pass before you finish.**
- `./scripts/dev.sh e2e <file> [--grep <pattern>]`: targeted Playwright tests
  against this worktree's stack. Select the affected specs or cases; see the E2E policy below.
- `./scripts/dev.sh android [--static] [--usb] [--target <id>]`: install Throw Dev; use
  `--static` for bundled code and offline testing. Host JDK 21, SDK 36 and adb are required.
  Live reload runs until Ctrl+C. On Linux, `down`, `destroy` and worktree removal also stop
  it; elsewhere it keeps running until Ctrl+C.
- `./scripts/dev.sh generate`: create a migration after editing `apps/server/src/db/schema.ts`.
  Commit the generated SQL and journal.
- `./scripts/dev.sh backup <command>`: server backups for this worktree. See `docs/backups.md`.
- `./scripts/dev.sh production-smoke`: disposable production boot/migration/backup/restore check.
- `./scripts/dev.sh logs app`, `psql`, `shell`, `seed`, `reset -y`: see `./scripts/dev.sh help`.
- `pnpm format` (host): apply Biome formatting and import sorting.

A fresh demo seed connects the admin’s Throw project to `iiloni/throw`. House move stays
available for testing connection setup. Existing demo tasks and connection edits survive
re-seeding. Run `./scripts/dev.sh github-sim pr-ready THR-1` to move its draft PR to review,
then `checks-pass THR-1`, `review-approve THR-1` and `pr-merge THR-1` with the same command.
Use `github-sim release --tag v0.2.0` to bind the next release.
`./scripts/dev.sh activity-sim` makes unread Activity for the seeded admin: an agent of theirs
(`Dev agent`) comments on random open tasks and changes their priority over MCP, through a
token made and deleted for the run (`apps/server/src/dev/activitySim.ts`; `--tasks`,
`--project`, `--mention` and the rest in `./scripts/dev.sh help`). See `./scripts/dev.sh help`
for manual connection overrides. On a fresh demo, `./scripts/github-seed-test.sh` verifies
that a second seed preserves the GitHub fixtures.

Seeded logins: `admin@example.com` / `adminadmin` and `user@example.com` / `userpassword`.

Throw's worktree ports (20080 to 24000) and Compose project names (`throw_*`) do not overlap
Catch's, so stacks of both run side by side on one machine.

### Pull requests and CI

- For new features and code fixes, use a draft PR targeting `main` by default unless the
  user explicitly requests a different workflow. Work in the assigned checkout; if it is
  on `main`, create a feature branch there. If the assigned checkout is on a worktree
  placeholder branch (e.g. `t3/<id>`), rename it to a semantic name — `<type>/<short-description>`
  using the Conventional Commit type as prefix (e.g. `docs/squash-merge-policy`) — before
  opening the PR, so CI runs once against the final name.
  Commit and push reviewable changes, open the
  draft PR and include its link in progress updates. Reuse an existing PR for the branch
  rather than creating a duplicate. Read-only questions do not require a PR.
- Assign the PR to its creator by default. With `gh pr create`, use `--assignee @me`;
  when reusing an existing PR, check its author and add that author as an assignee.
- Add a small set of existing descriptive labels when opening the draft: `enhancement`
  for features or improvements, `bug` for defect fixes, `documentation` for substantive
  documentation changes, `accessibility` for accessibility work and `maintenance` for CI,
  build tooling, dependencies, refactoring or test infrastructure. Choose labels that
  reflect the actual scope; do not create new labels or apply unrelated issue-status
  labels during routine PR work. Descriptive label edits neither restart CI nor authorize merging.
- Iterate on the draft without `merge on pass`. Regular checks run on updates.
  Run targeted local E2E for affected behavior with the host-scaled worker count. Reserve
  `--workers=1` for low-memory hosts or isolating a flaky test. Do not run the full local E2E suite
  as a routine finishing check.
  Also run the affected cases in Firefox when changing navigation/transitions, scrolling or
  fixed/sticky layers, focus/keyboard handling, or browser APIs with different engine support,
  and whenever a bug is reported in Firefox or a Firefox-based browser such as Zen. Keep
  this targeted; ordinary features and the default Chromium/Android checks do not need a
  second full suite. Report the tested browser version and any remaining coverage limits.
  For visual rendering bugs, verify painted frames rather than computed CSS alone. Firefox's
  screenshot API can omit active view transitions; use an isolated display recording for
  those transitions (see `docs/ci.md`).
  Request an early full suite only for sweeping changes that benefit from broad regression
  coverage (for example, shared navigation, sync or test infrastructure changes), or when
  the user explicitly requests one. Offload it to GitHub by adding `run e2e` to the draft
  with `gh pr edit <number> --add-label 'run e2e'`; agents may do this without merge approval.
  For other changes, `merge on pass` runs the tests selected for the whole PR by
  `scripts/change-scope.ts` (see `docs/ci.md`). `run e2e` forces the full suite.
  After the requested E2E jobs finish, inspect their results and remove `run e2e` with
  `gh pr edit <number> --remove-label 'run e2e'` if upcoming commits do not need another
  full run. Keep it while fixing E2E failures or iterating on sweeping changes that still
  warrant full coverage, and reapply it later when another full run is justified.
  Wait until the run finishes before removing it. CI label edits cancel superseded runs.
  `run e2e` requests tests only: keep the PR a draft and do not enable auto-merge or merge
  without separate approval. See `docs/ci.md` for repository setup and commands.
- Use the AI review process below when the developer requests or approves a review,
  or has applied `ai review`. Recommend a review for changes to the areas listed
  there, but wait for developer approval before requesting it. The label is advisory
  and does not authorize merging.
- Without `merge on pass`, a PR reports `checks before approval`, which is red only when something
  failed, and GitHub blocks the merge because the required `validation` check never reported.
  `merge on pass` means functionality and design are approved and authorizes merging
  once required checks pass.
- A change confined to documentation (`docs/`, root Markdown, the PR
  template, `LICENSE`, `.gitignore`, `cubic.yaml`; the list is `scripts/change-scope.ts`)
  runs `check` and skips E2E, on its PR and on `main`. It still needs `merge on pass` to
  pass `validation`. One other file in the change makes it code. Do not add `run e2e` to
  such a PR.
- After the user approves functionality and design for merging, mark the PR ready and add
  `merge on pass`. Fix failures with the label left in place, then squash-merge. If a fix changes the approved functionality or design, disable pending
  auto-merge, return the PR to draft, remove the label and obtain renewed approval.
  The local `./scripts/dev.sh check` requirement still applies.
- Once the user approves the feature for `merge on pass`, shut down this worktree's dev
  stack with `./scripts/dev.sh down` from this checkout. Approval means the user is done
  manually testing the feature, so free those resources while CI runs. If failed tests
  need local investigation or fixes, bring it back with `./scripts/dev.sh up`, then run
  `./scripts/dev.sh down` again when the local work and checks are finished.
- A PR does not have to be up to date with `main` to merge: its checks ran on GitHub's
  merge of the branch with `main` as it stood then, and a passing result stays valid when
  other PRs land. Do not update the branch just because `main` advanced, since every
  update reruns the selected tests.
- When validation passes, look at what reached `main` since the branch last included it
  (`git fetch origin main`, then `git diff --stat HEAD...origin/main`) before merging. If
  none of it touches the files or the behavior your PR changes, squash-merge as it is (`gh pr merge <number> --squash`;
  the repo ruleset only allows squash merges). If it
  does, or the branch conflicts, merge `main` into the branch yourself, read how the two
  changes combine, fix what does not fit, run targeted checks and push; that update is
  worth the rerun. Squash-merge by hand after this look rather than enabling auto-merge ahead
  of it. Also update to pick up a fix for a failure that came from `main`.
- After approval, monitor the latest commit's checks (`gh pr checks <number> --watch`),
  investigate failures, fix them and push updates until required validation passes.
  Continue through the authorized squash-merge and verify the PR is actually merged, then update
  local `main` and clean up the worktree. Opening a PR or enabling auto-merge alone does
  not complete the task.
- Your task ends with your PR merged. Do not watch `main` CI afterwards or take on a
  failure there: a red `main` only blocks releasing that commit, and the user starts an
  agent for it when needed. Do not fix a failure that comes from `main` inside an
  unrelated PR; report it instead.
- Write PR descriptions for a reviewer who has not seen the conversation. Lead with the
  feature, improvement or fix and what it enables or changes. Include motivation or a
  before/after example when useful; a linked issue is optional.
  Summarize the final scope, relevant validation (passed, failed or still pending) and
  material limitations. Scale detail to the change: simple PRs need only a short paragraph
  plus validation. Use a Conventional Commit title, update the title/description when scope
  changes and use `.github/pull_request_template.md` for the body, including when creating
  PRs through a CLI or API. Fill its sections, remove instructional comments and omit empty
  optional review notes. Omit conversation history or abandoned approaches unless they
  explain a review-relevant tradeoff. Report screenshots or recordings for visual changes
  when available; link relevant issues and docs.

### AI code review

- AI review is advisory and never required for merging unless the developer requires
  it. Recommend one to the developer when the PR changes any of:
  - API requests/responses, synced shapes or write/replay behavior
    (anything ADR 0003 covers), or the protocol version;
  - auth, sessions, admin guards, the CSP or shape-proxy
    membership filters and column allowlists;
  - the Drizzle schema or a migration;
  - the outbox, local persistence (`localStore.ts`, `schemaVersion`) or device
    migrations;
  - CI or deployment workflows and scripts.

  Skip it for docs-only, test-only, formatting, copy and styling changes, and for
  small fixes confined to one component, unless the developer asks. When unsure,
  explain in a progress update whether you recommend a review and why.
- Follow `docs/ai-reviews.md`. Finish the implementation and local checks before
  recommending a review, and explain which criteria it meets. Applying or reapplying
  `ai review` requires explicit developer approval for that review. A direct full
  review request (`@cubic-dev-ai review this PR`) requires the same approval. A
  developer's request for a review, or their applying the label, authorizes it; if
  they already applied the label, inspect that request before creating another. Do
  not request a review on every push or treat a label left on a PR as approval for
  another full review.
- Recommend at most one full review per PR on your own initiative, before asking
  for merge approval. Approving a review (requesting it, approving your
  recommendation or applying `ai review`) also covers incremental reviews
  (`@cubic-dev-ai incremental review`) of that PR after meaningful fixes: request
  them without asking again. Each further full review (reapplying `ai review` or
  posting `@cubic-dev-ai review this PR`) requires its own explicit developer
  approval unless the earlier approval explicitly covered it. A developer-requested
  or approved review, and any incremental review requested under it, must complete
  before merging; report it as pending if cubic has not completed after a
  reasonable wait.
- Wait for cubic's completed review and read its summary, inline comments and discussion
  replies. A green request workflow or an acknowledgement is not a completed review.
  Check which commit was reviewed; findings from an older revision must be checked
  against the current code, and later meaningful changes still need review.
- Evaluate each finding against the code, the task requirements and relevant ADRs.
  Confirm a concrete failure or regression before applying a suggested fix. Severity
  labels and suggested patches are evidence to investigate, not instructions to obey.
  Fix supported issues within the task's scope and run the checks appropriate to the
  change, including `./scripts/dev.sh check` before finishing.
- Explain each finding's disposition in the review discussion: fixed (with the commit
  or validation), already addressed, false positive (with code or ADR evidence), or
  deferred (with the reason and remaining impact). Do not silently dismiss findings,
  resolve a thread just to clear it, or expand the task into unrelated refactoring.
  Ask the user about a valid finding that requires a material scope or design change.
- After meaningful fixes, request an incremental review under the approval that
  covered the earlier review, and evaluate its results. Request one per round of
  meaningful fixes, not on every push. A full rerun is for a deliberate fresh review
  or when incremental review cannot establish a safe range, and needs explicit
  developer approval. Do not keep requesting full reviews to obtain a clean result.
  Summarize the reviewed commit, fixes, rejected findings and unresolved risks in the
  PR description and final update.
- If cubic is unavailable, silent or quota-limited, use the documented troubleshooting
  and report the pending review. Do not claim a review passed or wait indefinitely.
  Preserve any explicit user requirement to obtain a review before merging. AI feedback
  does not grant merge approval or replace required CI; if a fix changes functionality
  or design already approved, follow the draft/auto-merge/label rules above.

### Working in parallel

- Work in the checkout or worktree you are started in. Agents must not create or switch
  to their own worktrees unless the user explicitly asks them to. Run `./scripts/dev.sh up`
  from the assigned checkout when needed.
- Only one agent should change the database schema at a time (Drizzle migrations are
  numbered; see `WORKTREES.md`).
- When asked to merge a worktree into `main`, squash-merge through its GitHub PR after required
  checks pass. Then fast-forward the primary checkout's
  `main` from its configured upstream, after checking its working tree. Never force-push
  `main` or bypass its required PR/check rules.
- When your work is committed and merged, finish with `./scripts/worktree.sh self-remove -y`
  from inside the worktree. It refuses to delete uncommitted work.

## How data flows

1. Clients read through **TanStack DB collections** (`apps/web/src/lib/collections.ts`), which
   Electric keeps in sync with Postgres. Each user's collections are kept in SQLite on the
   device (`lib/localStore.ts`, ADR 0002), so the app shows its data offline.
2. Clients never talk to Electric directly. `GET /api/shapes/*` is an auth proxy that pins
   each shape to rows in the signed-in user's workspaces and an explicit column list.
3. Rows belong to a workspace, and a user reaches them through the
   `workspace_members` filter (ADR 0004). Personal reminders, comment reads and notifications also
   belong to one user (ADRs 0021–0023). The first version has one member per workspace.
4. Writes are optimistic and queued: `write()` applies them to the collection immediately and
   stores them in an outbox, which sends them to the REST API in order, retrying until the
   server has them. The API returns the Postgres `txid` so the optimistic state is dropped
   once Electric streams that transaction back, or `{ txid: null }` for a replayed write it
   already applied.
5. IDs are UUIDv7 and are generated **on the client** so rows can be created offline.
6. Components call actions in `apps/web/src/lib` (such as `lib/projects.ts`) rather than
   mutating a collection directly. Those actions wrap their changes in `write()`; collections
   have no mutation handlers, so a change outside `write()` throws.

When adding a synced table: add it to the Drizzle schema with a `workspaceId` (or a parent
that has one), generate a migration, add a Zod schema to `packages/shared`, add a shape in
`routes/shapes.ts` with a membership filter and a column allowlist, add write routes that
check membership, return `{ txid }` and are safe to replay, then add a persisted collection.
If clients write to it, add it to `writableCollections` and `send()` in `collections.ts`.

## Conventions

### API compatibility

- Read [ADR 0003](docs/decisions/0003-api-compatibility.md) when changing API requests,
  responses, synced shapes or write/replay behavior. Review old client → new server **and**
  new client → old server; shared TypeScript types only check one build.
- Deployed previews use protocol 1. Keep `API_PROTOCOL_VERSION` and `SUPPORTED_API_PROTOCOLS`
  in `packages/shared/src/protocol.ts` unchanged for UI changes, compatible fixes and
  additions with working fallbacks.
- For an incompatible contract, increment the client protocol and
  server maximum. Raise the minimum when old clients cannot work. Add boundary tests, document
  the upgrade order and use a breaking Conventional Commit.
- Shape column changes also require the collection's `schemaVersion` bump. Changes to queued
  write formats need a lossless device migration; the protocol gate and schemaVersion do not
  migrate the outbox. Never clear local data or classify protocol rejection as a permanent
  write failure to resolve incompatibility.
- New data routes are gated by default. Use `compatibleFetch` for client REST requests and
  `compatibleShapeFetch` for Electric. Keep bootstrap and auth requests backward compatible.

### General

- Use Conventional Commits: `<type>(<optional scope>): <description>`, for example
  `feat(board): add status columns` or `fix(sync): retry interrupted writes`.
  Use `!` or a `BREAKING CHANGE:` footer for breaking changes.
- TypeScript strict everywhere. No `any`; validate unknown data with Zod.
- Request and response shapes come from `packages/shared`. Do not redeclare them in an app.
- Style with Tailwind utilities and the tokens in `apps/web/src/styles.css`. Tokens already
  handle dark mode via `light-dark()`, so avoid `dark:` variants. The tokens are Catch's;
  keep the two apps' look in step unless the spec says otherwise.
- Motion and touch are part of the product (see the principles in `docs/spec.md`). Design
  for touch first: no hover-only controls on mobile widths.
- Controls appear only when they are usable. Do not add UI that advertises capability.
- Add UI primitives with `pnpm dlx shadcn@latest add <component>` from `apps/web`; they land
  in `src/components/ui` and are ours to edit.
- Feature components go in `apps/web/src/components/<Name>/<Name>.tsx` with a
  `<Name>.test.tsx` next to them.
- Every Postgres query that touches workspace data filters by membership
  (`memberWorkspaces` in `apps/server/src/lib/workspaces.ts`).
- Keep comments for the *why*; do not narrate the code.

### Motion and transitions

Throw moves as Catch does (Catch's `docs/decisions/0003-design-system-and-motion.md`).

- Use the presets in `apps/web/src/lib/motion.ts`, and `--ease-emphasized` in CSS. Do not
  invent durations or easings, and do not animate layout changes with CSS transitions.
- Springs keep motion interruptible: a new target picks up the current velocity.
  - `springs.snappy` (0.3 s, bounce 0.2): small controls, tab indicators, press feedback,
    icon swaps.
  - `springs.smooth` (0.4 s, bounce 0.15): surfaces changing size, the drawer, cards
    reflowing.
  - `springs.bouncy` (0.45 s, bounce 0.28): surfaces that should feel thrown or pop open.
  - `springs.pane` (0.45 s, no bounce): edge-docked panes and side columns, where bounce
    would pull them off the screen edge, and clipped surfaces changing height, where a bounce
    below the new height would cut off their content.
- `curves` (`EASE_EMPHASIZED = [0.2, 0, 0, 1]`) are for what a spring's overshoot would
  break: full-screen container transforms (`expand`, `collapse`), startup and entry settles
  (`enter`), and surfaces folding to zero (`fold`, where bounce dips below zero).
- When a change mounts heavy content or re-measures cards, start the animation after paint
  (`afterPaint`) or step it by painted frames (`animateSteady`, `animateSteadySpring`), so
  layout work does not eat the opening frames. During a continuous pointer resize (a split
  handle, a window drag), track the width directly with no spring lag, and spring again once
  it settles (Catch's `RESIZE_SETTLE_MS = 150` in `NoteGrid`).
- Keep elements mounted and animate their geometry (or FLIP them) rather than swapping
  components between layout states.
- A fade that is the whole transition (nothing moving under it, such as the board
  cross-fade) takes `curves.enter`'s 420 ms and gentle curve. The short, front-loaded fades
  under a page slide are timed to ride under its movement; on their own they read as a blink.
- Respect `useReducedMotion()`: switch in place, or fade with `curves.fade`.
- Page changes use view transitions and entry motion (ADR 0013); the task side column is
  ADR 0012.

### Shared files

`foundation.json` lists the files kept the same in Catch, Throw, Bounce and Dial through
[foundation](https://github.com/iiloni/foundation). `check` and CI fail when one was edited only
here. To change one:

1. Edit and test it here as usual.
2. Carry the edit into a worktree of the `foundation` checkout beside this repo, on a new branch:
   `node scripts/foundation.ts propose <worktree>`. Open a draft PR there that names every app it
   affects. The owner approves it like any other PR.
3. Once it has merged, run `node scripts/foundation.ts sync` here and commit the result with the
   change that needed it. The other apps get their own sync PRs.

If this app has to go first or needs a lasting difference, add the file to `forks` in
`foundation.json` with the reason. Foundation's sync PRs (`foundation/sync`) merge when CI passes,
without another approval; leave them alone unless one fails.

### Porting from Catch

Much of what Throw needs already exists in Catch (`iiloni/catch`): the dock and its glass,
the keyboard and safe-area handling, split view, the BlockNote editor, nested tags,
attachments, backups, invites, release channels and the Android project. Port a piece when
a feature needs it rather than ahead of time, and adapt it to workspaces instead of user
ids. Do not add a dependency on Catch's repository; the two release independently, and only
the files above are shared.

## Gotchas

- A new workspace package needs its own `node_modules` volume in `docker-compose.dev.yml`,
  or the container will install dependencies into the bind-mounted checkout.
- `pnpm-lock.yaml` started as Catch's. Dependency names that contain "catch" (such as
  `@babel/plugin-transform-optional-catch-binding`) are real; do not rename them.
- Electric rows skip the collection's Zod schema, so column types that need parsing (such as
  `timestamptz` into `Date`) go in a `parser` option on the collection's `shapeOptions`.
- A shape's `where` uses a subquery on `workspace_members`. Electric moves rows in and out of
  a shape when membership changes, so do not denormalize a user id onto rows to filter them.
- The shape proxy answers `no-store`. Electric's responses are cacheable, and a browser that
  kept them would restart a reload from an old snapshot that counts as caught up.
- A shape's first response (`offset=-1`) is the shape as Electric first built it, not as it
  is now. Tests read a shape with `shapeRows` in `e2e/helpers.ts`, which follows its log.
- `throw` is a Java keyword, so the Android application id cannot be `org.iloni.throw`.
  The permanent application id is `org.iloni.throwtasks`; dev and preview add `.dev` and
  `.preview`, with names Throw Dev and Throw Preview.
- All clients authenticate with Better Auth bearer tokens (`set-auth-token` header), not
  cookies, so the Android app on another origin shares the web app's code path. Only the
  signed token from `set-auth-token` works as a bearer token.
- The first signup becomes admin. Further signups need invites (`REGISTRATION=closed`, the
  default; ADR 0018). Dev stacks set `REGISTRATION=open`.
- With several accounts signed in, browser addresses start with `/u/<n>` (ADR 0016). The
  router never sees it, but `window.location.pathname` does: compare `currentPath()` and
  build a raw `<a href>` or a full page load within the account with `pagePath`.
- The app draws edge to edge. Pad fixed UI with the `--safe-top` / `--safe-bottom` tokens.
  The root sets `--keyboard` through browser viewport/VirtualKeyboard tracking; the shell
  uses `--dock-*` for the phone dock. Catch's native KeyboardInsets plugin owns system
  insets and keyboard animations on Android;
  Capacitor SystemBars inset handling is disabled to avoid competing owners. Android Back
  dismisses open sheets through `lib/backButton.ts` before navigating history.
- Android WebView can drop the page's tiles while the app is in the background and then show
  only its background on return until the first touch. `MainActivity` asks for a fresh frame on
  every warm resume (`ResumeRepaint.java`); keep that in place when changing its lifecycle.
  A background memory trim handled once the window is shown again blanks it the same way, so
  `onTrimMemory` redraws the WebView then.
- On a phone every sheet is the drawer (ADR 0009): one shell-owned glass surface whose
  collapsed header is the dock. Show content in it rather than adding a sheet, overlay or
  `BottomSheet`. Desktop has no drawer: use the rail, a panel sized to the window or a
  centred dialog.
- The drawer draws a screen's dock, pages and backlog in the shell (`DrawerHost`), outside
  the screen's React tree, so they read the shell's contexts. A board boundary's contexts
  reach them through `Board/drawerBridge.tsx`: a context the boundary adds for its cards or
  task content joins `BoardDrawerBridge`, or drawer content reads its default. The board
  stays painted under a drawer page; while search rests over all of it (`useCoverBoard`,
  `isBoardCovered`) its cards change place at once rather than moving under the glass.
- TanStack DB is pre-1.0. Keep its usage inside `src/lib/collections.ts`, `src/lib/localStore.ts`
  and route files so upgrades stay contained.
- Bump a collection's `schemaVersion` in `collections.ts` whenever the columns its shape syncs
  change, or devices keep reading rows of the old shape from their local database.
- A collection syncs only while something reads it, unless it sets `startSync: true` and
  `gcTime: 0` as statuses and tasks do. A write to one that is not syncing waits the full
  hand-over time for a transaction it never streams.
- A cold start is phased (`lib/startupPhases.ts`, THR-214): the critical collections a board
  paints from (`CRITICAL_COLLECTIONS`, workspaces and projects first) read the device's SQLite
  first, while `shapeFetch` holds every Electric request and the other collections, which
  `collections.ts` starts afterwards (`syncedLater`), hold their SQLite calls. A new collection
  a board's first paint needs joins `CRITICAL_COLLECTIONS`. `useLocalRowsReady` counts a
  collection only once its stored rows are committed, not at the metadata commit before them.
- Electric streams an update for any write to a row, even one that changes no synced column.
  A task update that changes nothing must skip the `UPDATE` and answer `{ txid: null }`.
- Raw shape messages (what `shapeRows` returns) hold every value as a string: booleans are
  `true` in a snapshot but `t` in later changes, and `jsonb` is a JSON string. The client's
  parser handles both.
- E2E tests run against the dev server, which serves each module at its source path. A test
  can `import('/src/lib/tasks.ts')` inside `page.evaluate` to drive the app's own actions
  without UI (`e2e/tasks-offline.spec.ts`).
- Collections open the signed-in user's local database when the module loads (top-level
  await), so signing in does a full page load. Offline, collections never become ready (that
  needs the server); pages wait with `useAwaitingSync`, not `isLoading`.
- The dev server has no service worker, so a page cannot load code offline in development.
  E2E tests for offline behavior block `/api` instead (see `e2e/projects.spec.ts`).
- A production build precaches the app and checks uncached build metadata. Update prompts
  wait for drafts to close and writes to reach durable storage before activating/reloading.
  Editors must acquire `lib/useUpdateReloadBlocked.ts` while holding unsaved drafts.
- Import `test`, `expect` and Playwright types from `./fixtures` in E2E specs. Its browser
  fixture restarts app loads that Chromium drops with `net::ERR_NETWORK_CHANGED` when
  another stack changes the host's networks. The app retries its own data requests.
- E2E setup goes through `e2e/helpers.ts`: `signUp` makes the account through the API and
  stores its session as the app does.
- An E2E test that only uses `request` is tagged `@api` and runs once in the `api` project
  instead of once per layout. A test of behavior no layout changes (sync, the outbox) skips
  one layout with `test.skip(isMobile, reason)`, provided another test in the file still
  drives the same screens on both.
- The production server sends a content security policy (`lib/securityHeaders.ts`) that
  Vite's dev server does not. A script, frame or request to another origin works in
  development and is blocked in production until the policy allows it.
- Traces slow every E2E test, so only the rerun of a failed test records one
  (`playwright.config.ts`). A test that passes on its rerun is reported as flaky, which fails CI.

## Shipping and operating

Read `docs/releases.md`, `docs/deployment.md` and `docs/backups.md` before changing releases
or production operations. The owner chose an operator-owned combined Compose directory
with separate app databases/Electric instances and decoupled image updates. Never remove
the shared Postgres volume to roll back Throw. Publishing releases, pushing tags, creating
repository secrets and changing repository settings each require specific owner approval.
Collect credentials only through private secret entry, never chat; never commit signing keys.
