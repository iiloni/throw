# Task data model

Status: agreed with the owner on 2026-10-13. Projects, statuses, priorities, keys, tasks,
subtasks, tags, task relations, the trash, the conflict rule, the log's sync, comments with replies and mentions
are built; the
timeline has a data layer but no view. Decisions taken while building it are under
[Implementation notes](#implementation-notes).

This states the model behind tasks precisely enough to implement: the entities, their
fields, who assigns each value, how rows are ordered and what the server does with each
write. The reasons are in ADR 0005 (conflicts), ADR 0006 (the activity log) and ADR 0007
(identifiers). The product behaviour is in [spec.md](spec.md).

Items marked **(default)** were not discussed with the owner. They are the implementer's
starting point and can change without a new decision.

## Rules that apply to every table

- Every row carries a `workspaceId`, and shapes and queries filter on membership of it
  (ADR 0004). Rows below a project carry a `projectId` as well, so membership of a single
  project can be added later without changing a table. The server sets both from the parent
  row; a client never chooses them freely.
- Ids are UUIDv7 made on the device, except where a table says otherwise.
- **Who sets it** is one of:
  - *Client*: the value in the write is stored.
  - *Server*: the server sets it when it applies the write. The device's optimistic row
    holds nothing for it (or a placeholder for a time) until the synced row arrives.
  - *Fixed*: set at creation and never changed.
- The server dates changes to all tables using its own clock. A personal reminder is the
  exception for scheduling inputs: the user chooses its wall time or snooze instant.
- A create is safe to replay: one whose id the user already has answers `{ txid: null }`.
- An answer of `{ txid: null }` to a create or an update also has an `appliedTxid` where a row can tell
  which transaction made the change (ADR 0002), so a device whose first answer was lost can keep it.

## Personal task reminder

Each user may have one reminder per task or subtask. The primary key is `(user_id, task_id)`.
The server derives `workspace_id` from the task and binds the row to the corresponding
workspace membership. Removing the membership, deleting the user or purging the task deletes
the reminder. Changing a reminder writes only personal data.

| Fields | Set by | Meaning |
| --- | --- | --- |
| `kind`, `starts_at`, `time_zone`, `recurrence` | Client | Time reminder, initial wall time, fixed zone or null for floating, and optional repeat rule. |
| `snoozed_until` | Client, cleared by server | Instant at which to ring a snoozed reminder. |
| `next_at`, `last_fired_at` | Server | Pending wall time and last ring instant. Both can be null. |
| `fire_at` | Server | Indexed next instant, private to the scheduler. |

The shape includes only the current user's reminders. Trashed tasks keep their reminder
in the shape while the scheduler and alarm feed skip them. Account-wide quick times, zone
and snooze length live in `reminder_settings`. Browser subscriptions are keyed by user and
endpoint. The VAPID pair lives in `push_keys`. See [ADR 0021](decisions/0021-reminders.md).

## Workspace

| Field | Who sets it | Notes |
| --- | --- | --- |
| `instructions` | Client | Workflow instructions for agents, in Markdown or plain text ([ADR 0014](decisions/0014-mcp-server.md#workflow-instructions)). Nullable, trimmed, at most 8,000 characters. Empty text is stored as null. |

## Project

Additions to the existing `projects` table.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `key` | Server | The prefix of task identifiers. Empty on the device until the project syncs. |
| Task counter | Server | The last number handed out. Not synced to clients. |
| Priority names | Client | Five optional names, one per rank. An empty name shows the default: Critical, High, Default, Low, Very Low. |
| `instructions` | Client | The same for one project, read after its workspace's and adding to them. Same rules. Not recorded in the structure log. |
| `deletedAt` | Server | Set while the project is in the trash. |
| `icon` | Client or server | A bundled icon's name, or `custom:<hash>` for the project's uploaded image, which only the server writes. See Project icon below. |

**Key.** The create request carries a proposed key. The server stores it, or when another
project in the workspace has it (projects in the trash count), the proposal with the
smallest number from 2 up that makes it unique. A later change to a taken key is refused
with 409. Format **(default)**: one to six characters, `A` to `Z` and digits, starting
with a letter.

**Creation.** The create request also carries the project's first statuses, with ids made
on the device, and the server inserts the project and its statuses in one transaction. A
new project starts with one status in each category **(default names)**: Backlog,
In progress, Done, Cancelled. A project can therefore be created and filled with tasks
offline.

**Trash.** Deleting a project sets `deletedAt`; restoring clears it. Everything in a
trashed project counts as trashed without being written to. Purging a project from the
trash deletes it and everything under it for good.

## Status

One row per status of a project.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | |
| `projectId` | Fixed | |
| `name` | Client | |
| `color` | Client | Optional named palette color for the status stripe and controls. |
| `category` | Fixed | `backlog`, `active`, `done` or `cancelled`. |
| `position` | Client | Fractional index among the statuses of the same category. |
| `isDefault` | Client | The status a task takes when it is dropped on the category. |

Rules the server enforces:

- A project always has at least one status in each category. Deleting the last one is
  refused.
- Each category has exactly one default. Making a status the default clears the flag on
  the previous one in the same transaction. The default cannot be deleted; make another
  the default first.
- A status cannot be deleted while a task uses it, counting tasks in the trash.
- Deleting a status removes the row. Old log entries still show its name (see
  [Activity entry](#activity-entry)).
- A new task with no status given takes the backlog category's default.

Statuses are shown by category in the order backlog, active, done, cancelled, then by
position.

## Task

A subtask is a task with a parent. There is one table.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | |
| `projectId` | Fixed | A task stays in its project. |
| `number` | Server | The number in `CAT-12`. Empty until the task syncs. Unique in the project, never reused. |
| `title` | Client | |
| `description` | Client | BlockNote JSON, text only. |
| `descriptionVersion` | Client | A UUIDv7 made on the device for each description save. Used only to detect conflicts. |
| `statusId` | Client | A status of the same project. |
| `priority` | Client | A rank from 1 (Critical) to 5 (Very Low). New tasks get 3. |
| `size` | Client | Nullable smallint. 1–5 mean XS, S, M, L and XL. Existing tasks and new tasks without a size have null. |
| `position` | Client | Fractional index; see [Ordering](#ordering). |
| `parentId` | Client | Empty for a top-level task. |
| `primaryTagId` | Client | Optional. |
| `closedAt` | Server | When the task entered a done or cancelled status. |
| `deletedAt` | Server | Set while the task is in the trash. |
| `createdAt` | Server | |

Secondary tags are separate rows, one per task and tag, so adding or removing one tag
never conflicts with another device doing the same to a different tag. See [Tag tree](#tag-tree).

**Identifier.** Shown as the project's key, a hyphen and the number. The server takes the
next number from the project's counter in the transaction that creates the task, holding a
lock on the project row. A replayed create takes no number. A task with no number yet
shows no identifier.

**`closedAt`.** Set to the server's time when a status change takes the task from a
backlog or active status into a done or cancelled one, or when a task is created in one.
Cleared when it moves back to a backlog or active status. Unchanged by a move between two
closed statuses.

**Subtasks.** One level deep. A parent must be a top-level task in the same project, out of
the trash when a task moves under it, and a task that has subtasks cannot be given a parent. Each has its own status, number, priority,
size, tags, comments and log; a parent's status follows its subtasks only when they finish.
A closed parent may take open subtasks (follow-up work under a shipped epic): nothing reopens or
refuses it, the board shows such a subtask as a card of its own while it is open, and MCP's
`create_task` and `update_task` say in their `notice` that the parent is closed. A parent change
is one `parentId` before/after write, from the app (`nestTask`, `promoteSubtask`) or MCP's
`update_task`; an agent's lands after the new parent's subtasks, or at the top of its priority
when it leaves its parent, as the app's does.

**Parent completion.** The server moves a parent to its project's default done status (the
project's first done status if none is the default), stamps `closedAt` and keeps its position,
in the transaction of the write that takes away its last open subtask: a status change into a
closed category, a move to the trash, a purge, or a `parentId` change that takes it out of that
parent (`apps/server/src/lib/parentAutoComplete.ts`). This holds for devices, MCP and GitHub status
rules alike. It applies when:

- the parent is in a backlog or active status and not in the trash itself;
- every subtask whose own `deletedAt` is empty is in a done or cancelled status;
- at least one of those is done.

Only an open subtask leaving the parent's open work completes it. Moving a finished subtask
between closed statuses, trashing, restoring or purging one, or creating one already closed
does not, so a parent that was reopened by hand stays open. Nothing reopens a parent. A GitHub
delivery whose rule moves the parent itself decides its status.

The parent gets its own history entry and `task.updated` webhook, by the user, token or
integration that finished the subtask. A device hears of it through sync, not its own write; a
status it queued for the parent before that is stale under [the conflict rule](#update), so
bulk actions write parents before their subtasks.

Writes that hold several tasks take their rows in id order: a subtask with its parents, and all
the tasks of a GitHub delivery with theirs. Siblings finishing at once take turns on the parent,
and the last one completes it.

**Trash.** Deleting a task sets `deletedAt`; restoring clears it. A task counts as trashed
when it, its parent or its project has `deletedAt` set. Trashing a parent writes nothing to
its subtasks, and restoring it brings them all back. A subtask trashed on its own stays
trashed when its parent is restored. The trash is emptied only by hand. Purging a task
deletes it, its subtasks, comments, log entries and tag rows for good.

### Ordering

- A board column shows its tasks by `priority` (1 first), then `position`, then `id`.
  Compare positions with `comparePositions`.
- Two devices can hand out the same position. The `id` breaks the tie.
- A top-level task's position orders it within its status and priority. A subtask's
  position orders it within its parent, and the view that shows subtasks as cards on the
  board reuses the same value.
- The closed zone is sorted by `closedAt`, newest first.

## Tag tree

Adapted from Catch ADR 0016. Tags belong to a project and its workspace, never a user.
Every member who can write tasks can manage that project's tags **(default)**; there is
no separate tag-owner or administrator role.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | UUIDv7. |
| `workspaceId` | Server, fixed | From the project. |
| `projectId` | Client, fixed | Validated through workspace membership; never moved across projects. |
| `name` | Client | Trimmed, 1–100 characters, as in Catch. |
| `parentId` | Client | Nullable; a tag of the same project. No depth limit. |
| `color` | Client | Nullable palette color, roots only. Descendants inherit. |
| `icon` | Client | Nullable bundled Lucide name, roots only. Descendants inherit. |
| `position` | Server | Nullable fractional index within the tag's siblings. |

- Siblings with manual positions sort first by position, then by name and id for ties.
  Siblings without positions sort by name and id. MCP can reorder siblings, and reparenting
  clears the old position. Names need not be unique, including among siblings. IDs identify
  tags and full paths provide context.
- A non-null color belongs to at most one root **per project**, as in Catch per user.
  Null means no color and may occur on many roots. The primary tag's root determines a
  task's color; without a complete valid root path, the color helper returns null.
  Moving a branch or recoloring a root changes derived colors without rewriting tasks.
- Creation validates the parent, root appearance and color uniqueness. An existing id in
  the same project is a replay and answers `{ txid: null }`; an id elsewhere answers 409.
- App edits apply only the fields sent, in server arrival order. Unchanged edits skip the
  UPDATE and answer `{ txid: null }`. MCP edits compare the before values described in
  [ADR 0014](decisions/0014-mcp-server.md). Tree edits have no activity log.
- Moving under self or any descendant is refused with 409. A missing or foreign-project
  parent is refused. Moving a colored/icon-bearing root under another tag must explicitly
  clear its color and icon in that write, as in Catch. Promoting a child to root starts
  with no color/icon unless supplied. Parent and project never silently fall back.
- A delete removes the entire current branch, including children added by another member
  before the delete arrives, as in Catch. It never deletes tasks. Primaries in the branch
  become null and secondary rows for that branch disappear, including on closed/trashed
  tasks, atomically. Unrelated assignments survive. Deleting an absent/inaccessible id is
  an idempotent no-op. Each affected task gets a server-written updated activity entry
  with old tag names and the clearing/removals **(default)**. These entries get server-made
  UUIDv7 ids, since no task update supplied a change id. The tree edit itself has no log.
- Hierarchy edits and assignment writes serialize per project with a transaction advisory
  lock, taken before task locks, so concurrent moves cannot create cycles and assignments
  cannot race a branch deletion. Purges retain their existing row-lock behavior.

### Secondary task tags

`task_tags` has `taskId` and `tagId` as its composite primary key (no separate UUID), plus
server-set, fixed `workspaceId` and `projectId` from the task. Task and tag must belong to
the same project. Task/project/workspace purges and tag deletion cascade these rows.

Creates accept `primaryTagId` and `secondaryTagIds`; absent fields mean null/empty. Updates
accept a before/after `primaryTagId` and a list of `{ tagId, present }` secondary operations.
A request may mention each secondary tag only once. Different secondary tags never interfere;
adds/removes of the same tag apply on arrival, with already-present/absent operations doing
nothing. Change-id replay protects these operations from being applied again after another
write. A missing tag is recorded as invalid, even for a remove; creates leave it off.

Unlike Catch's array normalization, secondary ancestors and descendants can coexist
**(default)**. The same tag may be both primary and secondary **(default)**; badges show it
once, primary first, but both roles are retained. This preserves the agreed independent
per-tag conflict rule: selecting or moving one tag never silently removes another member's
assignment. Picking a primary does not mutate secondary rows.

Activity items use `primaryTagId` and `secondaryTags`. Each secondary operation has its own
item, with additive `tagId`, previous/requested equal to the tag id or null, and names for
both values. Invalid create tags are recorded with `applied: false, reason: invalid`.
Primary changes follow ADR 0005 (including stale before invalid). Tag names are snapshots;
renames and deletion never rewrite history. This is an additive extension of the entry format.

Task write responses keep `txid` for the tasks shape only, and add `secondaryTagsTxid` only
when secondary rows changed. Tag-delete responses similarly add `tasksTxid` and
`secondaryTagsTxid` only for affected shapes. A replay names what its first try changed the same way, in
`appliedTxid` and `appliedSecondaryTagsTxid`. This avoids waiting for a transaction on a
shape that will never stream it. Tags and secondary rows always sync and persist, even
without a tag screen open. Adding tags raised the tasks shape schemaVersion to 2; both tag collections started at 1.

No plain-color adoption or note-color fallback is ported: Throw tasks have no stored color.
The tag rollout kept protocol 1 (ADR 0003). Old clients work with the new server;
new tag routes and shapes require the new server. Existing queued task
writes keep their format and receive null/empty tag defaults; device rows are resynced after
the task shape version bump, and no outbox is cleared.

## Task relation

A link between two tasks of one workspace, in the same project or different ones
(`task_relations`, 2026-11-22). Relations are informational: no write to a task checks them.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | UUIDv7, so a relation can be made offline. |
| `workspaceId` | Server, fixed | From the tasks, which must share it. |
| `sourceTaskId` | Fixed | The task that blocks or duplicates. |
| `targetTaskId` | Fixed | The task blocked or duplicated. |
| `kind` | Fixed | `blocks`, `duplicates` or `relates_to`. |
| `createdAt` | Server | |

- A relation is never edited: changing one is a remove and an add.
- It has no `projectId`, since its two tasks can be in different projects. Membership of a
  single project, if it comes, will filter relations through their tasks.
- `relates_to` is symmetric, so its pair is stored with the lower id first (`canonicalPair`
  in `@throw/shared`), on the device and again on the server, with a check constraint.
  `(sourceTaskId, targetTaskId, kind)` is unique and a task cannot relate to itself.
- The server refuses the reverse of a directed relation with 409: with B blocks A stored,
  A blocks B is refused, and likewise for duplicates. Writes over one pair serialize on a
  transaction advisory lock after both tasks are held with key share, in id order, so two
  devices cannot each add one direction. Longer cycles (A blocks B blocks C blocks A) are
  allowed **(default)**.
- A create whose id is stored with the same pair and kind is a replay; with another pair it
  is 409. A create for a link already stored under another id (two devices offline) changes
  nothing. Both answer `{ txid: null }`, and the device's optimistic row gives way to the
  synced one. Tasks that are missing, unreachable or purged answer 404.
- A delete of a relation that is gone or unreachable answers `{ txid: null }`.
- Purging either task, or a project or workspace, removes its relations by cascade.
- A task is blocked while a `blocks` source is neither in a done or cancelled status nor
  trashed (with its parent or project counting, as for any task). A blocker the device
  does not hold does not count (`openBlockers`).
- Each add and remove writes an `updated` entry on both tasks with one `relations` item:
  `relationId`, `relation` (how that task sees it: `blocks`, `blocked_by`, `duplicates`,
  `duplicated_by` or `relates_to`), `previous`/`requested` of null and the other task's id
  (added: `null` → id; removed: id → `null`), and the other task's identifier at the time
  in the names. Entry ids are the server's, since the relation's own id makes it
  replayable. Each also queues a `task.updated` webhook with `changedFields: ["relations"]`.
- The `task-relations` shape syncs every relation in the user's workspaces, and its
  collection always syncs (schemaVersion 1) so cards are marked offline. No existing shape,
  collection or queued write format changed, so protocol 1 stands (ADR 0003). The release
  ships server and client together, so no capability flag gates the new routes.

## Task writes

### Size compatibility

The tasks shape includes nullable `size` and the tasks collection uses schemaVersion 3.
Electric decodes the smallint. Rows from older servers without the column appear unsized.
Queued creates without `size` default to null on the server, and updates without a size
change preserve the stored value. The collection refresh requires no outbox migration.

Protocol 1 still accepts the requests sent by `v0.1.1-preview`. That client can read the
expanded shape and falls back to generic wording for unfamiliar history fields. The new
client omits size on unsized creates and learns whether it can edit sizes from
`taskSize` on `/api/compatibility`. It remembers the flag for offline use on that server.
On a server without the flag, size edits wait in the outbox for server support.

### Create

The request carries the client-set fields and the task's id, which is also the id of its
"created" log entry.

| Situation | Result |
| --- | --- |
| The status no longer exists | The task takes the backlog default status. The log entry says so. |
| A tag no longer exists | The task is created without it. The log entry says so. |
| The parent is in the trash | Created. The subtask is trashed with its parent. |
| The parent or project was purged | 404. The write is dropped with a notice. |
| The parent is itself a subtask | 409. The write is dropped with a notice. |
| The id is already the user's | `{ txid: null }`: a replay. |

### Update

One request changes one task. It carries:

- A **change id**: a UUIDv7 made on the device for this change to this task. It becomes the
  log entry's id. A request whose change id the server has already recorded answers
  `{ txid: null }` and does nothing.
- Each changed field as **the value the device held before the change and the value
  wanted**. The outbox has both for every queued mutation.

For each field the server compares the "before" value with the task's current one:

| Field | Compared on | Applied when |
| --- | --- | --- |
| `title`, `priority`, `size`, `statusId`, `parentId`, `primaryTagId` | The value | The current value equals the "before" value and the new value is valid. |
| `description` | `descriptionVersion` | The current version equals the "before" version. The new document and version are stored together. |
| Trash state | In the trash or not | The task's own state equals the "before" state. The server sets or clears `deletedAt` with its clock. |
| `position` | The status, priority and parent it was computed for, sent with it | After the rest of this write is applied, the task has that status, priority and parent. |
| A secondary tag added or removed | Nothing | Always, if the tag exists. Adding one that is present, or removing one that is absent, changes nothing. |

A value is invalid when the status or tag does not exist in the project, or when the
parent would break the one-level rule.

What happens to the write:

- Fields that pass are applied. Fields that do not are left as the server has them. The
  rule is per field, and the request succeeds either way.
- One log entry records the fields applied and the fields not applied. App position changes
  are omitted from history. MCP position outcomes are kept for replay, and successful agent
  reorders appear in the task history.
- The server substitutes nothing in an update. A task moved to a deleted status stays where
  it was.
- The response returns the transaction id when the task row changed and `{ txid: null }`
  when it did not, since the tasks shape would never stream that transaction. It also lists
  the fields that were not applied, so the client can tell the user. How it tells them is
  not decided.
- A task in the trash, or closed, is updated like any other.
- A task that was purged answers 404 and the write is dropped with a notice.

### Purge

Permanent deletion of a trashed task or project. Replaying it answers `{ txid: null }`.

## Activity entry

Written only by the server, in the transaction of the write it describes. Append-only:
entries are never edited, and are deleted only when their task is purged. Synced to
clients, which cannot write to it.

| Field | Notes |
| --- | --- |
| `id` | The task's id for the "created" entry, otherwise the change id of the update. |
| `taskId` | |
| `userId` | The user who sent the write or authorized the MCP token. |
| `viaTokenName` | The MCP token name at the time of the write, or null for an app write. |
| `viaAgentId` | The [agent](#agent) the token acted as at the time, or null for an app write. Follows a merge. |
| `createdAt` | The server's time when it applied the write. |
| `kind` | `created` or `updated`. An app update that only moved a position is kept as `reordered`, on the server only (see [Implementation notes](#the-log-and-comments)). |
| Changes | A list with one item per field the write touched. A successful MCP reorder can add a position item. |

Each item in the list holds:

| Part | Notes |
| --- | --- |
| Field | Which field. |
| Previous value | What the server held before the write. |
| New value | What the write asked for. |
| Names | For a status or tag, its name at the time, for both values. |
| Applied | Yes or no. |
| Reason | When not applied: the field had changed (`stale`) or the value was not valid (`invalid`). On a `created` entry, also used to say a status or tag was replaced or left off. |
| Rejected document | Only for a description that was not applied: the document the device sent. |

A description item holds no text otherwise: it says the description changed.

The list is open: a field joins the log by adding items, with no schema change (`changes` is
a `jsonb` column, synced whole). A device shows an item whose field it does not know
generically, or skips it; it never drops the entry. Tag items:

- `primaryTagId`: as a status item, with the tags' names.
- `relations`: one item per relation added or removed; see [Task relation](#task-relation).
- `secondaryTags`: one item per tag added or removed, with that tag's id in an additional
  `tagId`. `previous` and `requested` are the tag's id or null (added: `null` → id;
  removed: id → `null`), with names for both. A tag that no longer exists is recorded with
  `applied: false` and `reason: invalid`, also on a `created` entry that left it off.

The timeline orders entries and comments together by `createdAt`, then `id`. A device may
show its own queued writes in the timeline as pending, under the ids they will have.

## Comment

Created, edited and deleted by clients through the outbox, like projects are today.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | |
| `taskId` | Fixed | |
| `userId` | Server | The author. |
| `viaTokenName` | Server | The MCP token name at posting time, or null for an app comment. |
| `viaAgentId` | Server | The [agent](#agent) the token acted as at posting time, or null for an app comment. Follows a merge. |
| `replyToId` | Client | Fixed. The comment on the same task this one replies to, or null. Cleared when that comment is deleted. |
| `body` | Client | BlockNote JSON, text only, as the description **(default)**. |
| `createdAt` | Server | When the server received it. Empty on the device until it syncs. |
| `editedAt` | Server | Empty until the body is edited. |

- Only the author edits or deletes a comment.
- Deleting removes the row. Replaying the delete answers `{ txid: null }`.
- Edits are applied in the order they reach the server **(default)**; the conflict rule for
  tasks does not apply.
- Comment edits and deletions are not recorded in the activity log.
- A comment on a purged task answers 404 and is dropped with a notice.
- **Replies** (THR-196). A reply names the comment it answers, which must be on the same
  task: one on another task answers 422. Comments stay one flat list in server order, and a
  reply opens with a one-line quote of its comment rather than nesting under it. A reply to a
  reply is allowed. The target is never changed by an edit.
- **A reply outlives its comment.** Deleting a comment clears `replyToId` on its replies
  (`ON DELETE SET NULL`), which become plain comments, and a reply queued in an outbox for a
  comment deleted meanwhile is kept as a plain comment rather than refused. MCP, which is
  online, refuses a `replyToId` it cannot find on the task instead. A device that still shows
  a reply whose comment has gone draws "Original comment deleted" until the change syncs.
- Servers without replies (ADR 0003) say so through the `commentReplies` capability; the app
  then offers no Reply and sends no `replyToId`, which their strict schema would refuse.

## Mentions

A mention names a workspace participant in a comment by who they are, not by spelling
(THR-196): it keeps pointing at them through renames and is shown with their name now.

- **Participants** are the workspace's members, by user id (`person`), and its members'
  agents, by agent id (`agent`; see [Agent](#agent)). `GET /api/workspaces/:id/mentionables`
  lists them for members, each with its current name and, for an agent, its subtitle, look,
  whether it is paused and whether it is connected: whether some token or app of its owner in
  the workspace can act as it, pinned to it or shared with it (`selected` or `all`, THR-237).
  A device keeps the last answer for offline use, and Settings asks again when a token's or
  app's agents change.
- **Stored** in the comment's body as a BlockNote link to `throw-mention:<kind>:<id>` whose
  text is `@` and the name at the time (`mentionLink` in `packages/shared`'s `mentions.ts`,
  used by both apps). Readers accept `user` as an alias for `person`. A new inline node type
  would stop older apps opening the comment
  (BlockNote refuses a document with an unknown node); a link loads anywhere. Older apps
  show it as a link with that text, drawn without its address, so clicking it there opens
  the current page in a new tab. The app accepts the address (`isValidLink` in
  `mentionPlugin.ts`) and a click on a mention goes nowhere.
- **Written** from the `@` menu in a comment, which offers the members other than the writer
  and agents with a connected token that are not paused. Others stay mentionable by id, and
  their pills still draw. Over MCP an agent types `@Name` in Markdown, and the
  server links it to the one participant with that name, in any case, longest name first
  (`@Throw Orchestrator` over `@Throw`). A name two participants share, an unknown name and
  text in code or a link stay text.
- **Shown with the name now**: the app sets each mention's text from the device's list
  before drawing or editing a comment (`withMentionNames`), and draws it as a quiet pill,
  stronger where it names the person reading. MCP reads it as `@` and the current name.
  Someone no longer in the workspace keeps the name they were mentioned by.
- **Reported to agents.** `get_task` lists each comment's `mentions` (`kind`, `id`,
  current `name`) and `mentionsYou` for the agent behind the calling token; `list_changes`
  and comment webhooks list them for a created or edited comment (ADR 0014, ADR 0015).
  Newly mentioned people can receive [activity notifications](#activity-notification).
  A webhook can link to one agent (`webhooks.mention_agent_id`,
  THR-216) and follow its mentions alone or, with `webhooks.agent_trigger`
  `project_and_mentions` (THR-252), every change in its project as well, and `list_changes({ mentionedOnly: true })` reads
  only the comments that mention the calling agent. Both count a new reply to the agent's
  comment as a mention (THR-251), which `get_task` and `list_changes` mark with
  `repliesToYou`.

## Agent

Who a person connects to a workspace through MCP (`agents`, THR-201): an owner, a workspace
and a name, unique for that owner in that workspace, apart from the tokens it connects with (a
token's name is for its machine, an agent's for the role mentions show). Each MCP token, static
or OAuth, acts as one (`mcp_tokens.agent_id`), or, shared (THR-237), as one of several per call.

| Field | Notes |
| --- | --- |
| `name` | Shown in mentions, comment pills and history. At most 80 characters. This, `subtitle`, `color` and `icon` are edited in Settings and through [`update_agent`](decisions/0014-mcp-server.md#webhook-and-agent-settings). |
| `subtitle` | Its role in a few words (“Reviews PRs and specs”), shown beside its name. Nullable. |
| `color`, `icon` | The project vocabulary, tinting its pills and avatar. A custom image is refused. |
| `instructions` | Its role instructions in Markdown, as a workspace's (8,000 characters). Read through `initialize` or `list_agents`. Edited in Settings and through [`update_agent_instructions`](decisions/0014-mcp-server.md#workflow-instructions). |
| `paused` | Its tokens are refused with a 403 while set, and the `@` menu leaves it out. |
| `access` | What its clients may do over MCP (THR-215): `read_comment`, `contributor` or `full` (the default, and every agent's before tiers). |
| `projectScope` | `all` (the default) reaches every project in the workspace, now and later; `selected` reaches only its rows in `agent_project_scopes`. The API says `projectIds`: null for all, or the allowlist. |

- **Chosen** when a static token is created or an OAuth app is approved: an existing agent of
  the owner's in the token's workspace by id, or one by name, which joins the agent of that
  name or starts one. A client that sends neither gets the agent named as the token, as
  before. Renaming a token never renames or moves its agent.
- **Attributed.** Comments and history entries record the agent behind their token
  (`viaAgentId`, backfilled from the token at migration), so badges, reply quotes, history and
  MCP's `byYou` follow the agent, not the token, after the token moves.
- **Managed** in Settings → Agents (`/w/:workspaceId/agents`, `/api/agents`): edit, pause,
  move one connection to another agent (what it wrote stays with the agent it was), merge
  (one transaction that moves its tokens, repoints `viaAgentId` and rewrites
  `throw-mention:agent:<id>` in comments and their history, links its webhooks to the target,
  which then follow the target's pause and projects, then deletes it) and delete one with
  nothing connected, which deletes the webhooks linked to it. Each card lists and edits its
  linked webhooks and adds one already linked (THR-252). Each connection shows when it was last used (`mcp_tokens.last_used_at`,
  written at most once a minute).
- **Linked webhooks** (THR-252, ADR 0015) follow only what the agent may read: nothing while
  it is paused, nothing in a project outside its scope, and never its own writes. A webhook's
  project must be one the agent reaches when they are linked; narrowing the agent's projects
  later, or merging it into an agent that reaches fewer, drops what its webhooks have waiting
  from the projects it left, and Settings flags the mismatch.
- **Access** (THR-215) is the agent's, not its tokens': every token of an agent shares its
  tier and projects, read with the credential on each request, so a change applies from the
  next one. A moved connection or a merged agent's tokens take the target's. Tiers widen:
  `read_comment` reads its projects (projects, statuses, tags, tasks, comments, history,
  relations, releases and the change feed), comments and reacts; `contributor` also creates,
  edits, moves, trashes, tags, relates, links and releases tasks. The `full` tier also manages
  projects, statuses and tag definitions. A Full agent can edit instructions for projects it
  reaches and its own role instructions even if it reaches no projects. Editing workspace
  instructions or another agent's role instructions requires access to every project.
  The other agent must also be on the same shared connection.
  An agent with `selected` projects sees no other project's rows in any tool or in
  `list_changes`. Writes to other projects return a “not found” error. A relation needs
  both ends in reach to be listed, added or removed, though `blocked` still counts a
  blocker it cannot see. A scoped agent cannot `create_project` or `move_project`, which
  act on the whole rail. `agent_project_scopes` (agent, project) rows cascade from both: an agent's
  go with it (or with a merge), and a project purged for good leaves every allowlist; one in
  the trash stays listed for when it is restored. Only Settings → Agents changes access
  (`PATCH /api/agents/:id` with `access` and `projectIds`, projects of the agent's workspace
  only, behind the `agentAccess` capability); no MCP tool does.
- **Changes by agents** (THR-332, ADR 0014). `agent_changes` keeps the latest five changes agents
  made over MCP to each webhook (`webhook_id`) and to each agent (`agent_id`; exactly one is
  set): the acting agent (`via_agent_id`, which follows a merge, and its name then), the token's
  name, and `fields`, each a setting with its value `before` and `after`. The webhook and agent
  lists return them as `agentChanges`. Rows go with their webhook or agent. The table is
  server-only, left out of backups and cleared by a restore.
- **Shared tokens** (THR-237, ADR 0014). A token or app's `agent_scope` is `pinned` (the
  default: `agent_id` is its agent), `selected` (it may act as the agents in
  `mcp_token_agents`, token and agent, both cascading) or `all` (any of its owner's agents in its
  workspace, now and later). A shared token's `agent_id` is its default agent, or null when
  every MCP call names its agent with `asAgent`; a check requires it for `pinned`, and a
  `selected` token's default is one of its agents. Each call acts as the agent it resolves to,
  with that agent's pause, access, projects and attribution, and `list_agents` lists them.
  Deleting an agent is refused (409) while tokens are pinned to it, as under Managed, and
  leaves shared ones without it (its allowlist rows go and a default of it is set null); a
  merge repoints pinned tokens,
  defaults and allowlists. Settings → Agents lists shared tokens under each agent as
  `sharedConnections`. `comment_activity` and `structure_activity` record `via_agent_id` as
  `task_activity` does, so a shared token's agents tell their writes apart in `list_changes`,
  and reactions record it too, so each agent reacts for itself (see Comment reaction).
- Revoking a token leaves its agent, which stays mentionable by id. Deleting an agent forgets
  it: what it wrote keeps `viaTokenName` and reads as from that token, and its mentions keep
  the name they were written with; merging is how its work moves to another agent. Agents are
  backed up with the workspace; their tokens never are.

## Comment reaction

One emoji one reactor put on a comment, added and removed by clients through the outbox
(`comment_reactions`, synced as `comment-reactions`).

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | UUIDv7, so a reaction can be added offline. |
| `commentId` | Client | Fixed. The server copies the comment's workspace, project and task. |
| `emoji` | Client | One emoji, stored fully qualified (`❤` becomes `❤️`), at most 32 UTF-16 units. |
| `userId` | Server | The person who reacted. |
| `viaTokenName` | Server | The MCP token reacted through, or null for the person's own. The token's id stays on the server. |
| `viaAgentId` | Server | The [agent](#agent) the token acted as (THR-237), null for the person's own. Synced (THR-238): the app names and marks each reactor by its agent, and by the token's name before it knows the agent or from an older server, which leaves it out. MCP names it on each reactor. Follows a merge. |
| `createdAt` | Server | When the server received it. A device placeholder until it syncs. |

- **A reactor is a person, or that person through one token as one agent.** A person's 👀 and
  the same person's agent's 👀 are separate reactions, so an agent acknowledging a comment
  never stands in for its owner, and two agents sharing a token (THR-237) react, see `byYou`
  and remove apart. Each reactor holds an emoji on a comment once (a unique constraint over
  comment, user, token, agent and emoji, nulls not distinct); a merge folds an emoji both
  agents held through one token into the target's.
- **Adding is idempotent.** A create resent with its id answers `{ txid: null }`, and one for
  an emoji the reactor already holds under another id (two devices offline, an agent asking
  twice) changes nothing and answers `{ txid: null }`. Reusing an id for anything else is 409.
- **Removing** takes one of the reactor's own reactions off; another reactor's is 403. A
  reaction that is gone or out of reach answers `{ txid: null }`.
- **Reactions are acknowledgements, not changes.** They write no activity entry, no
  change-feed entry and no webhook. An agent that reacts to say it has read a comment never
  wakes another agent, or itself, with that reaction, whatever a webhook's `ignoreTokenWrites`
  says. Agents read reactions through `get_task`.
- Reactions go with their comment (a deleted comment or purged task cascades) and with the
  account that made them. A revoked token's reactions stay, named as they were made.
- A reaction on a comment that was deleted while it waited in an outbox answers 404 and is
  dropped. The app offers reactions only on comments the server has received.
- Servers without reactions (ADR 0003) say so through the `commentReactions` capability; the
  app then hides them and holds the shape back.

## Comment read

How far each person has read each task's comments, across their devices (THR-240,
[ADR 0022](decisions/0022-comment-read-state.md)): `task_comment_reads`, synced as
`comment-reads`. The primary key is `(user_id, task_id)`. As with a reminder, the server copies
the task's `workspace_id` and binds the row to that workspace membership, so leaving the
workspace, deleting the account or purging the task deletes it, and the shape holds only the
signed-in user's rows (`user_id = $1`).

| Field | Who sets it | Notes |
| --- | --- | --- |
| `taskId` | Client | Fixed. |
| `readAt` | Client, kept monotonic by the server | The newest comment time (the server's clock) the person has had on screen in the task's Comments tab. |
| `userId`, `workspaceId` | Server | The reader, and the task's workspace. |

- **Only forward.** `POST /api/comment-reads` takes a batch of `{ taskId, readAt }` (up to
  2000) and keeps, per task, the later of the stored and sent times, so a replay, a late outbox
  write or another device's older read never makes comments new again. A time ahead of the
  server's clock is cut to it. A write that moves nothing answers `{ txid: null }`, and a task
  out of reach (purged meanwhile, another workspace) is skipped rather than refused.
- **Private and quiet.** No activity entry, change feed or webhook; MCP does not read it.
- **The device still says where reading began.** Each device keeps its own record
  (`lib/commentsSeen.ts`), whose `since` counts every older comment as read there. A card's
  comments are new after the later of that record and the synced row, so a new device or an
  upgraded one lights up nothing it did not before. The first time a device reaches a server
  with read state it sends the task reads its record holds and records completion when the
  server acknowledges them.
- Servers without it (ADR 0003) say so through the `commentReads` capability; the app then
  holds the shape back, writes nothing and reads only the device's record.

## Activity notification

The server folds external events into `task_notifications`, keyed by `(user_id, task_id)`
([ADR 0023](decisions/0023-notifications.md)). The `notifications` shape carries only the
signed-in user's rows. The server copies the task's workspace and project. The membership,
project and task foreign keys all cascade on deletion.

| Fields | Meaning |
| --- | --- |
| `lastEventAt`, `readAt` | Server event time and the reader's furthest acknowledgement. Unread when `readAt` is null or earlier than `lastEventAt`. |
| `eventCount`, `kinds`, `hasMention` | Count of writes, distinct enabled reasons and whether any was a mention. The next event after a read resets all three. |
| `latestKind` | Leading reason for the latest event, one of `mention`, `reply`, `comment`, `status`, `created`. |
| `latestActor` | User with ID and name, agent with agent ID and name, or GitHub. |
| `latestSummary` | Task key and title, plus the comment ID or the new status's ID, name and category. |

- `POST /api/notifications/read` accepts an array of 1–2000 `{ taskId, readAt }` pairs or
  `{ workspaceId, projectId?, before }`. Catch-up includes the cutoff. Reads only advance,
  capped at server time. A change returns its transaction ID, a replay `{ txid: null }`.
  With `markCommentsReadOnNotificationRead` enabled, the same transaction advances
  `task_comment_reads` through each changed mark.
- `GET` and `PATCH /api/notifications/settings` return the account's choices and
  `mutedProjectIds`. In `notification_settings` (keyed by user), `mentionsAndReplies`,
  `comments` and `statusChanges` default on. `newTasks` and coupled comment reads default
  off. `pushMode` accepts `off` (default), `mentions` and `all` for later delivery.
- `PUT` and `DELETE /api/notifications/muted-projects/:projectId` set and clear a mute
  and return the updated settings. Each `notification_muted_projects` row belongs to one
  user and project and cascades with the membership or project. Both preferences tables
  stay on the server.
- Read rows expire after 30 days. A subsequent event makes the row unread and protects
  it from pruning even though it keeps the earlier read time.

## Project icon

An image uploaded as a project's icon (THR-189, ADR 0019): one row per project
(`project_icons`, synced whole as `project-icons`). Only the server writes it.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `projectId` | Client | The key: a project has at most one image. Uploaded through `PUT /api/projects/:id/icon`. |
| `workspaceId` | Server | Copied from the project, for the membership filter. |
| `hash` | Server | The first 32 hex characters of the image's SHA-256. The project's `icon` names it as `custom:<hash>`. |
| `contentType` | Server | `image/png` or `image/webp`, read from the bytes, never from the request. |
| `data` | Server | The image, base64: a square of 16 to 512 px, at most 64 KiB. |

- **The app draws the upload.** It decodes PNG, JPEG, WebP, GIF or SVG on the device and draws
  it whole and centred into a 256 px square, written as WebP (PNG where the browser cannot
  write WebP, then smaller squares until it fits). SVG never reaches the server.
- **The server checks the bytes.** The upload is base64 JSON. The server reads the PNG or WebP
  header for the type and size and refuses anything else, not square, or out of range, with
  400. It hashes the bytes, upserts the row and sets the project's `icon` in one transaction,
  which records an ordinary project update in the structure log. An upload of the image the
  project already shows answers `{ txid: null }`. A project in the trash takes none (404).
- **A custom reference must name the stored image.** A create, update or MCP edit that sets
  `icon` to a `custom:` value other than the project's current one is refused with 400,
  unless it is the hash of the image stored for that project. So no client can point a
  project at another's image, and old clients can never write one.
- **Choosing a bundled icon or none deletes the image** in the same transaction, from any
  client or MCP. That is how the app removes one, offline too: it is an ordinary project
  update through the outbox. A replacement upserts the row in place. Purging the project or
  its workspace cascades.
- Uploading needs a connection; the app disables it offline and says so. Servers without
  images say so through the `customProjectIcons` capability; the app then offers no upload
  and holds the shape back. Older apps draw a `custom:` icon as the default folder.

## Link preview

What the server found at a web link in a workspace's task descriptions and comments (THR-31,
ADR 0020): one row per workspace and normalized URL (`link_previews`, synced as
`link-previews`). Only the server writes it.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `workspaceId`, `url` | Server | The key. `url` is the link without its fragment (`normalizeUrl`). |
| `status` | Server | `pending` until fetched, then `ready` or `failed`. |
| `title`, `description`, `siteName` | Server | From the page's Open Graph or Twitter tags or `<title>`, whitespace collapsed and capped. |
| `imageHash`, `imageWidth`, `imageHeight` | Server | The page's image as a WebP thumbnail in `link_preview_assets`, fit in 720 px. |
| `iconHash` | Server | The site's icon as a 64 px PNG in `link_preview_assets`. |
| `hue` | Server | An OKLCH hue (0 to 359) from the site's `theme-color` or its icon, or null for a gray or no color. |
| `fetchedAt` | Server | When it was last fetched. |

- **Writes queue them.** A task create, a description change, a comment create or a comment
  edit (from a device or MCP) adds a `pending` row for each new link in its text, at most 20
  per document, in its own transaction. A `failed` row linked again more than a day after its
  fetch goes back to `pending`. Nothing is queued while `LINK_PREVIEWS=false`.
- **A draft asks for them.** `POST /api/link-previews` with `workspaceId` and up to 20 `urls`
  queues a member's links as a write would, before the description holding them is saved, and
  answers `{ queued }` with the URLs it added or retried; 404 for a workspace the user is not
  in, 503 while fetching is off.
- **Refresh** (`POST /api/link-previews/refresh` with `workspaceId` and `url`, online only)
  sets a member's row back to `pending` and answers `{ txid }`; 404 for a row the user cannot
  reach or that does not exist, 503 while fetching is off.
- **Assets** (`link_preview_assets`: `hash`, `contentType`, `data`) are named by the SHA-256 of
  their bytes, shared by every workspace, served without auth at
  `/api/link-previews/assets/:hash` and never synced. Nothing deletes them yet.
- Rows go with their workspace. Removing a link from the text leaves its row; the app shows
  previews only for the links the text holds now.

## Attachment

A file on a task or a comment ([ADR 0025](decisions/0025-attachments.md)): `attachments`. The bytes are
on the server's disk under the row's id.

| Field | Who sets it | Notes |
| --- | --- | --- |
| `id` | Client | UUIDv7, so a file can be attached offline. |
| `taskId` | Client | Fixed. The server copies the task's workspace and project. |
| `commentId` | Client | Fixed. A comment of that task, or null for a file on the task itself. |
| `name` | Client | 1–255 characters. Control characters and slashes become `_`. The only field that can change. |
| `mimeType`, `size` | Client | Fixed. The type without its parameters, and the exact number of bytes the upload must have. |
| `kind` | Server | `image`, `video`, `audio` or `file`, from `mimeType`. Everything that could hold a script is a `file`. |
| `userId` | Server | Who attached it. Null once their account is gone. |
| `status` | Server | `pending` until every byte has arrived, then `ready`. |
| `width`, `height` | Server | As displayed, after rotation. Null when unknown. |
| `durationMs`, `frameRate` | Server | Of a video; a recording has a duration only. Null when unknown. |
| `hasPreview` | Server | Whether there is a WebP that fits 720 px: a small image, or a video's first frame. |
| `createdAt` | Server | |
| `deletedAt` | Server | Set when it is removed. Not synced: the shape leaves such rows out. |

| Request | Result |
| --- | --- |
| `POST /api/attachments` | 201 `{ txid, state: "pending" }`. A replay answers 200 with `txid: null` and the state now: `pending`, `ready` or `removed`. |
| `PUT /api/attachments/:id/content` | The raw bytes, from the uploader. 200 `{ txid, state }`, replays as above. |
| `PATCH /api/attachments/:id` | `{ name }`. `{ txid }`, null when nothing changed. |
| `DELETE /api/attachments/:id` | `{ txid }`, null when it was gone already. Also cancels an upload. |
| `POST /api/attachments/:id/restore` | Undoes a removal within seven days. 410 when the file has been deleted. |
| `POST /api/attachments/access` | `{ ids }`, up to 100. `{ links: [{ id, path }], expiresAt }` for the ready files the user can read, valid for an hour. |
| `GET /api/attachments/:id/content?access=…` | The file, or its preview with `&preview=true`; `&download=true` to save it. Ranges and `HEAD` work. |
| `GET /api/attachments/limits?workspaceId=…` | `{ available, maxBytes, types, quotaBytes, usedBytes }`. |

A refused file answers with a `code` beside the `error`:

| Status | `code` | |
| --- | --- | --- |
| 413 | `TOO_LARGE`, `QUOTA_FULL` | Over the limit for a file, or for the workspace. Pending files count. |
| 415 | `TYPE_REFUSED` | |
| 400 | `SIZE_MISMATCH` | Not the announced number of bytes. The upload can be sent again. |
| 503 | `NO_STORAGE` | The server has nowhere to keep files. Nothing is wrong with this one. |
| 507 | `NO_SPACE` | The disk is nearly full. |

A 404 means that the task, comment or attachment is out of reach, and a 403 that only the comment's
author, or the uploader, may do this. Purging a task, comment, project or workspace deletes the
rows. Trashing a task changes nothing. No activity entry, change feed or webhook yet.

A file that a device has not finished sending is in that device's `throw-files-<user id>` database,
not in the outbox ([ADR 0025](decisions/0025-attachments.md#on-the-device)).

## GitHub repository connection

A workspace's connection to one GitHub repository (THR-233, ADR 0017), and the projects that
follow it. All three tables are server-only: never synced, left out of backups and cleared by
a restore. Members manage them through `/api/integrations/github`.

| Table | Key | Holds |
| --- | --- | --- |
| `github_connections` | `id`; unique `(workspace_id, lower(repository))` | The repository as entered, `webhook` or `token` mode, on/off, the inbound URL's token, the encrypted webhook secret and optional token, and the last delivery's outcome. |
| `project_github_connections` | `(project_id, connection_id)` | A project that follows the connection. `workspace_id` is in both composite foreign keys, so a project binds only its own workspace's connections. |
| `project_github_settings` | `project_id` | The project's five status rules (`pr_draft_opened_status_id` … `issue_closed_status_id`), shared by every repository it follows. |

- **One connection per repository.** A second connection to the same repository in a
  workspace, in any case, is refused with 409; other workspaces have their own.
- **A delivery reaches every project that follows.** It is verified, deduplicated and its
  review or check signal stored once, on `github_deliveries` for the connection, then handled
  for each active bound project in id order. A connection that is off, or that no active
  project follows, records the delivery as ignored without claiming it.
- **Rules belong to the project.** Every target is one of the project's statuses; deleting a
  status sets the rules naming it to null. A project with no row has every rule off.
- **Purges.** Purging a project removes its bindings and rules and leaves the connection to
  the workspace. Deleting a connection removes its bindings and delivery receipts. Deleting the
  workspace removes everything.
- **Links and releases stay per project.** `task_github_links`, `github_releases` and
  `task_github_releases` keep their `project_id`; a repository two projects follow gets its own
  rows in each.
- **A link remembers the state its rules answered.** `task_github_links.rule_state`, kept off
  the synced shape, is the state the last state-changing delivery (`opened`, `closed`…) left the
  item in, null until one arrives. A status rule fires when a delivery changes it, so an
  `opened` that GitHub sends after the `labeled` that linked the item still fires, and a late
  `opened` after another change fires nothing (THR-257, ADR 0017).

## What other tables keep doing

Workspaces, projects, statuses and comments apply updates in the order they arrive, with a
request that carries only the changed fields, as the scaffold's project route does.

## Implementation notes

Decided while building the model (2026-10-14), where the sections above left a detail open.
The owner has not reviewed these yet.

### Writes

- **A field already at the wanted value counts as applied.** When the server's value equals
  the value an update asks for, the field is applied and changes nothing, whatever its
  "before" value was. Two devices that make the same change are not told of a conflict.
- **Stale before invalid.** A field that is both stale and invalid is reported as `stale`.
- **The log table exists now, and is written for every task write.** Recognising a resent
  update needs a record of every change id the server applied; without one, a lost response
  followed by another device's change would let the resend undo that change. That record is
  the activity entry, so `task_activity` is created and each create and update writes its
  entry, with every field it touched, applied or not. An update that only moves a position
  writes an entry with no changes, kept on the server only (see
  [The log and comments](#the-log-and-comments)).
- **A `created` entry** lists the title, status, priority and, when set, the size, description
  version and parent, each with no previous value. When the status the device asked for no
  longer existed, the status item names the status the task took and carries the reason
  `replaced`.
- **Purging only takes what is still in the trash.** A purge of a task or project that no
  longer counts as trashed (restored on another device) does nothing and answers
  `{ txid: null }`, so the restore stands and the write is not dropped with a notice.
- **Emptying the trash** is one write that purges each project and task the device listed:
  projects in the trash, and tasks trashed on their own whose parent and project are not.
- **Trashing a project already in the trash keeps its time.**
- **A create with a parent in another project** answers 409, like one whose parent is a
  subtask. A parent that does not exist answers 404.
- **Status writes** lock the project row, so the rules over a project's statuses hold under
  concurrent writes. An update cannot clear `isDefault`; making another status the default
  clears it. Deleting the default (which also covers the last status of a category) or a
  status in use answers 409, and the outbox drops the write with a notice.
- **Change ids are derived.** The outbox keeps a mutation's row before and after, but not
  its metadata, so the change id is derived from the queued write's idempotency key (a
  UUIDv7, whose time it keeps) and the task id. It is the same on every resend.
- **Writes queued by the previous client are carried over.** A project create queued before
  projects had statuses is sent with the starter statuses, under ids derived from the
  project's, so a resend sends the same ones. A project delete queued before the trash
  existed moves the project to the trash.
- **A create resent after its row was deleted elsewhere recreates it.** Creates are
  recognised as resends while their row exists; a status deleted, or a task or project
  purged, between a create and the resend of its lost response comes back. This holds for
  every table, as in the scaffold. Closing it needs a record of deleted ids.
- **Titles may be empty**, up to 500 characters, so a create is never refused for its title.
  A description is a BlockNote document or null; its version is null until the first save.

### Keys and priorities

- **A settled key can pass six characters.** The format applies to proposals and changes.
  A suffix added to settle a clash (`CATCAT2`) is stored as it is.
- **The proposal travels on the device's row.** The optimistic project has `key: null` and a
  device-only `proposedKey`, which the create request sends and the synced row replaces.
- **Deriving a proposal** **(default)**: the initials of a name of several words, otherwise
  the first three characters of the name, in capitals and without accents; `P` when nothing
  fits.
- **Priority names** are stored as a JSON array of five strings; an empty string shows the
  default name. A name is at most 30 characters **(default)**.
- **Existing projects** were given keys `P1`, `P2`... in workspace order, and the starter
  statuses, by the migration that added them.

### On the device

- **Server times are ISO strings** in UTC with milliseconds, so they compare as strings. A
  device stamps a placeholder from its own clock for `createdAt`, `closedAt` and `deletedAt`
  so a change shows at once; requests never carry them.
- **Statuses and tasks always sync**, whether or not anything on screen reads them, so a
  device has them before it goes offline.
- **Refused fields** reach the client through `onRefusedChanges` in
  `apps/web/src/lib/refusedChanges.ts`. Descriptions also retain a recovery draft on the
  sending device when their outbox response reports a refusal. A task-only notice derives
  from the signed-in user's refusals in the synced log, on every device. Its dismissal is
  a device-local preference scoped to server/account/task; new refusal ids bring it back.
- **Descriptions are directly editable**, without an edit mode or a Save button. Typing
  keeps a device-local draft; closing the task or opening another task queues it with the
  version editing began from. Route changes also flush the draft. The board still opens
  tasks through `openTaskId`; its optional `beforeLeave` action flushes before a close or
  switch, and can keep the task open if the latest text cannot be stored locally.
  `saveDescription` requires the captured version and queues nothing if the local row has
  changed. An untouched editor follows sync; a draft keeps its content and caret. Remote
  changes require reviewing the latest description, then choosing it or keeping the draft
  against that reviewed version for the next close. A further change requires a new review.
  Closing with an unresolved conflict leaves the draft for the next visit.
  Drafts and pending saves are kept in localStorage, scoped to server, account and task, and
  survive closing and reloading. The outbox response retains refused text even with the pane
  closed; an acknowledgement only clears the matching pending save. The server also keeps
  refused text in its activity entry. Sign-out clears the account's device drafts.
- **Deleting a project in the shell** moves it to the trash. Workspace trash lists trashed
  projects and independent task roots; project trash limits those task roots to one project.
  Restoring a parent reveals any subtask trashed separately, which keeps its own restore and
  purge controls. Inherited children have no independent controls while their owner is
  trashed. Emptying a project's trash queues only that project's independent task roots.

### The log and comments

Decided while building the log's sync and comments (2026-10-14). The owner has not reviewed
these yet.

- **App updates that only move a position are kept on the server.** The entry records the
  change id, without which a resent reorder
  could undo a later one. Such an entry has the kind `reordered`, and the shape syncs only
  `created` and `updated` entries. (Electric's `where` cannot test a `jsonb` value, so the
  shape cannot filter on an empty `changes` list.) The migration gave existing entries with
  an empty list that kind.
- **Entries and comments are timed under their locks** (`clock_timestamp()`, not the
  transaction's start time): an entry and a comment's `createdAt` once the task is held, a
  comment's `editedAt` once the comment is. When one write waits for another, the timeline
  still lists them in the order they were applied.
- **No task event was missing an entry.** Trashing and restoring a task are updates, logged
  as `trashed` items. A purge deletes the task's log with it. Trashing or restoring a
  project or a parent writes no entry on the tasks under it, as it writes nothing to their
  rows; the timeline can show that state from the project and parent. Purging a subtask
  writes nothing in its parent's log.
- **A refused status that was deleted has no name.** The server no longer has the status, so
  `requestedName` is null.
- **The log and comments always sync**, like statuses and tasks, so a task's timeline reads
  offline. Devices only read the log.
- **The timeline** orders entries and comments by `createdAt`, then `id`. A comment the
  server has not received yet has no `createdAt` on the device and goes last, in the order
  it was written; it will be dated after everything the device has seen. Entries with an
  empty list are skipped. Queued task changes are not shown as pending: their entries
  appear when the server writes them. `readTaskTimeline` and `useTaskTimeline` in
  `apps/web/src/lib/collections.ts` return it. The task view renders one row per write with compact field sentences,
  interleaved with comments. Creation condenses the title and status plus unavailable initial
  choices. It does not combine separate writes. Refused descriptions link to the existing
  recovery controls, which can also load the rejected document on another device without
  overwriting an existing draft.
- **Device times have millisecond precision**, so two writes to one task in the same
  millisecond are ordered by id.
- **Comment body** **(default)**: a BlockNote document like a description, but never empty
  (at least one block). Text-only is not checked on the server, as for descriptions.
- **Comment edits apply in arrival order** **(default)**. An edit that leaves the body as it
  is (including a resend) changes nothing, keeps `editedAt` and answers `{ txid: null }`.
- **Only the author** edits or deletes a comment; anyone else gets 403, and the outbox drops
  the write with a notice. A comment whose author's account was deleted can no longer be
  changed. Deleting a comment that is not there, or not reachable, answers `{ txid: null }`.
- **A comment on a task in the trash** is accepted, as an update to it would be.
- **On the device**, a new comment carries the signed-in user as its author, and an edit
  stamps a placeholder `editedAt`, until the synced row arrives. Purging a task does not
  delete its comments on the device; the server's cascade streams their removal.
- **A refusal names its entry.** `onRefusedChanges` listeners also receive the update's
  change id, which is the id of the entry recording the refused values (spec, open
  question 5).
- **Storage, measured** in Chromium's OPFS store (the web app's), 2026-10-14: 2,000 update
  entries (status changes with names, renames, priority changes, and status with priority)
  take **0.9 KB each** with the table's indexes, and comments of about 100 characters
  **1.1 KB each**. Of an entry, about 465 bytes are the row's JSON and 250 the sync metadata
  Electric stores with it. The persistence layer also keeps a replay log of up to 1,000
  transactions per collection for a day, which after a large first sync can briefly hold
  about as much again. ADR 0006 estimated 0.5 KB an entry; at the measured size, its busy
  solo user adds about 33 MB a year and a team of five about 82 MB, under the 200 MB limit.

