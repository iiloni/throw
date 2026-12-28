# 0015 — Outbound webhooks

Status: accepted (2026-11-22); quiet windows added 2026-11-23, made webhook-wide 2026-11-25,
typing heartbeat added 2026-12-04, quiet mode added 2026-12-04, mention webhooks added
2026-12-09, woken by replies 2026-12-11, linked to agents with project changes 2026-12-12 and
filtered by kind, status and source 2026-12-13, quiet mode's preview of what it holds
2026-12-13, status filters limited to status changes 2026-12-15 (THR-293), filters editable by
agents 2026-12-25 (THR-332)

## Context

An agent that works from a Throw project follows it with MCP `list_changes`
([ADR 0014](0014-mcp-server.md#change-feed)). Polling works, but an agent that sleeps
between tasks, such as a scheduled action that a webhook can start, needs to be woken
when something it cares about changes. Throw still runs no automations of its own.

## Decision

**Webhooks are an opt-in push companion to `list_changes`.** A signed-in user creates a
webhook in Settings for one workspace they belong to, optionally limited to one project.
When a write in that scope commits, Throw POSTs a small notice to the webhook's URL. The
notice says what kind of thing changed and where; it never carries task titles,
descriptions or comment text. The receiver calls `list_changes({ since: cursor })` for the
authoritative change and treats a webhook as a hint to look. A missed or dropped delivery
loses nothing, because the feed still has the change. Webhooks start no work in Throw and
change no task: the spec's no-automation rule stands.

### Events and payload

| Event | When |
| --- | --- |
| `task.created` | A task or subtask is created. |
| `task.updated` | A task's fields, tags, relations, position (from MCP), trash state or parent change. A relation announces both its tasks. `kind` is `updated`, `reordered`, `trashed` or `restored`. |
| `task.deleted` | A task is purged from the trash. Purging a parent announces each subtask too. |
| `comment.created`, `comment.updated`, `comment.deleted` | A comment changes. |
| `structure.updated` | A project, status or tag is created, edited, reordered by MCP, trashed, restored or deleted. One per project per transaction. |
| `webhook.test` | Settings' **Send test**. Sent at once, not queued, whatever the quiet window. |

Headers are `Content-Type: application/json`, `User-Agent: Throw-Webhooks/1`,
`X-Throw-Event`, `X-Throw-Delivery` (the delivery's UUIDv7, the same on every retry) and
`X-Throw-Signature: sha256=<hex HMAC-SHA256 of the raw body>`, keyed with the whole
signing secret as UTF-8. The body is:

```json
{
  "deliveryId": "…", "event": "task.updated", "workspaceId": "…",
  "projectId": "…", "projectKey": "THR", "entityType": "task", "kind": "updated",
  "taskId": "…", "taskKey": "THR-12",
  "actor": { "kind": "user", "viaTokenName": null },
  "changedFields": ["statusId", "position"],
  "statusTo": { "id": "…", "name": "Done", "category": "done" },
  "occurredAt": "2026-11-22T10:00:00.000Z"
}
```

`taskId`/`taskKey` appear for task and comment events, `statusTo` when a status changed,
and `changedFields` for task and structure events (`project.name`, `status.isDefault`, …),
so a receiver can filter without reading the feed. Comment events also carry `comment`: its `id`,
and for a created or edited comment its `replyToId` (or null), the `replyToAgentId` of the
agent who wrote that comment (or null; THR-251) and the `mentions` in it
(`[{ "kind": "agent", "id": "…", "name": "Throw Orchestrator" }]`, with current names), so an
agent can tell it was asked something without reading the feed. The text stays out (added
2026-12-05). Shared Zod schemas in
`packages/shared/src/webhooks.ts` describe the request and response bodies.

### What is announced

Deliveries are inserted in the same transaction as the write, from the shared write
functions MCP and REST already use, so a rolled-back write announces nothing and a
committed one is never missed. The write holds a key-share lock on the webhooks it queues
for, so a concurrent delete waits rather than breaking the write. Replayed and no-op writes, writes where every field was
refused, and a device's drag reorders (task or structure) are not announced. Writes made
through an MCP token are skipped by default (`ignoreTokenWrites`), so an agent is not woken
by its own changes; the payload's `actor` says which kind of write it was otherwise.

The owner's workspace membership is checked when a change is queued and again before each
send. A webhook whose owner has left the workspace stops delivering, and its queued
deliveries fail, as do those of a webhook that was turned off. A project webhook is quiet while its project is in the trash, apart from the change
that trashes it. Purging the project deletes the webhook (`ON DELETE CASCADE`) rather than
widening it to the workspace. Deleting the account or workspace deletes its webhooks.

### Quiet windows

A board's `+` makes a task at once, and every title keystroke, description save or tag
toggle after it is a write. Sent one by one, these wake an agent while the person is still
writing the task. Each webhook therefore has a **quiet window**, `quietWindowSeconds` from 0
(the default: every change is sent as it happens, as before) to 600. Settings offers 30 s,
1, 2, 5 and 10 minutes.

With a window, every change the webhook follows waits for a pause in all of them:

- **The window is the webhook's.** Any change the webhook follows (to any task, comment or
  project's structure) starts the window again for every delivery it has waiting: all of
  them are due the window after the latest change, a trailing debounce over the whole
  webhook. A person who edits one card, comments on another and triages a third keeps
  everything waiting until they stop, and is then announced as one burst. A change that
  sends nothing for now, such as making a blank `New task`, still counts as activity and
  pushes the others back. Changes the webhook does not follow (another project's, its own
  token writes when it ignores them, a device's drag reorders) do not. Held deliveries stay
  held and retries keep their schedule.
- **Folding.** What is announced is still kept per task and per project. A change folds into
  the webhook's waiting (unsent) delivery for the same task (`task:<id>`) or project
  (`structure:<projectId>`). The delivery keeps its ID. `occurredAt` is the latest change's
  and the actor is the person if anyone but a token took part, so an agent that skips its
  own writes still looks.
- **Net changes.** Task changes count by their effect. Each task write passes its activity
  items, and the waiting delivery stores (in `fold`, never sent) each field, secondary tag
  and relation as it was before the window's first change to it and after the latest.
  `changedFields` lists only what still differs, and `statusTo` appears only while the status
  does. Marking a task done by mistake and moving it back, or removing a tag and adding it
  again, leaves nothing, and such a delivery sends nothing. Status moves wait like any other
  change, so that an undone move is caught. A position left over from an undone move does not
  count, as device reorders are not announced; an agent's reorder does. A status filter also
  checks the net move. With only `Next` selected, `Implementation → Next → Review` leaves no
  move to announce. A title edit in the same window still goes out on its own.
- **New tasks.** A task created in the window is announced as `task.created` with the fields
  it was created with and any that changed since, whatever its initial or final status.
  A task still blank (titled `New task` with no description or tags and unchanged since)
  or in the trash sends nothing for now. Naming or restoring it announces it as created
  after the window. Creating and purging a task within the window removes its delivery.
  Held deliveries last a day (below), so a task first named later than that is announced as
  `task.updated`; `list_changes` still has its creation.
- **Comments** are written on purpose and are never folded: each comment event is its own
  delivery and does not fold into the task's waiting delivery, though like any change it
  pushes that delivery back. It waits out the window with everything else, so a comment and
  the edits around it reach the receiver together.
- **Comment reactions** send nothing. They are acknowledgements (an agent's 👀 says it has
  read a comment), so a delivery would only wake a receiver, possibly the reacting agent
  itself, with nothing to act on. They also stay out of the change feed and history.
- **Purges.** A purge (`task.deleted`) of a task announced before folds in, replacing
  whatever was waiting, and waits like any other change: a receiver woken mid-session would
  only find the person still working. A task created and purged within the window is
  dropped, as above.
- **Typing.** A description is a draft on the device until its pane closes, so a task titled
  and then described for longer than the window would be announced before its description
  reached the server. While someone types a description, the app sends `POST
  /api/tasks/:id/typing` on an edit at most every 10 s (`lib/typingHeartbeat.ts`): nothing
  during a pause or once the pane is gone, and nothing while signed out. The server
  checks membership and pushes back, like a change to the task would, what the webhooks that
  would follow it have **already waiting** (`extendWaiting`): it queues nothing, records no
  history, touches neither the task nor held deliveries and never brings a delivery forward,
  so with nothing waiting it changes nothing and does not take the workspace's lock. It
  heeds one heartbeat per user and task every 5 s. A heartbeat is a hint: never queued or
  retried, and an older server's 404 is ignored, so it needs no capability flag.
- **At once.** Only Settings' `webhook.test` is sent at once; it is not queued.
- **Structure** notices are not cancelled: they list every changed field, named after the
  first change, as within one transaction.

A delivery with nothing to send for now is `held`: not sent, but still open to later changes,
which compare with the same starting point. Held deliveries are deleted after a day like
finished ones; a change after that starts afresh. The fold keeps field values (titles among
them) only while the delivery waits: the worker clears it when it claims the delivery. Changing a webhook's window applies to what
is already waiting when it shortens it: nothing waits longer than the new window from now, so
setting 0 sends waiting deliveries at once. A longer window leaves them on their schedule,
and held deliveries stay held. Turning a window off does not unfold anything: later changes
are sent one by one.

Folding is safe under concurrent writes. A write that queues for a quiet window first takes
a transaction-level advisory lock for the workspace (`webhooks/<workspaceId>`), as does
changing a webhook's window, so writes that push back the same webhook's deliveries never
lock its rows in opposite orders. Only writes the workspace's quiet webhooks follow take it,
and they read those webhooks' windows again once they hold it, so a window shortened while
they waited is not undone by pushing deliveries back by the old one.
A partial unique index allows one waiting (`pending` or `held`, never attempted) delivery per
webhook and key. A write pushes back the webhook's pending rows, locks the waiting row for
its key (`FOR UPDATE`) and folds into it, or inserts with `ON CONFLICT DO NOTHING` and folds
on its next round when a concurrent write inserted first. The worker never takes the lock: it
claims with `SKIP LOCKED`, so it skips a row being pushed back or folded, and a write that
meets a row mid-claim waits for the claim and then leaves it alone, as it no longer counts as
waiting. A claimed row has an attempt, leaves the index and is never changed, so a change
after the claim starts a new delivery. After three contended rounds the change is queued on
its own rather than lost, even one that would have been held.

Every queueing or folding commit notifies the worker, which then sleeps until the earliest
due delivery (at most the 30-second poll), so windows shorter than the poll and deliveries
brought forward are sent on time.

### Quiet mode

A window ends by itself once changes pause. Someone about to make a batch of changes (triage,
a reshuffle, a plan written over an afternoon) may not want any time pressure at all, or may
not want an agent started until they say so. **Quiet mode** pauses webhooks until it is turned
off: the rail's toggle on a desktop, a switch in the phone's project switcher.

- **Whose.** Quiet mode belongs to a user in a workspace and pauses that user's webhooks there,
  since webhooks are their owner's. One member pausing never silences another's agent. It is
  stored as a row in the server-only `webhook_quiet_modes` (user, workspace, since): present
  means on. It is never synced, and like webhooks it is left out of backups and cleared by a
  restore.
- **While on.** Changes are queued as before, but every webhook it pauses folds as though it
  had a window, one with none included: task and structure changes fold into one delivery per
  task or project with only their net effect, and comments are queued each on its own. The
  worker claims none of the paused webhooks' deliveries, retries included, and leaves them out
  of when it next wakes. Delivery rows are not changed to pause them, so deliveries waiting
  when it is turned on are held too, and a `held` delivery (an undone edit, a blank new task)
  stays as `fold.ts` left it rather than being mistaken for one quiet mode held.
- **Turning it off** sends at once what has something to say: every unattempted `pending`
  delivery of those webhooks is due now, whatever its window, since the person has said they
  are done, and the worker is woken. `held` deliveries stay held, so a blank task or an edit
  made and undone in the batch sends nothing. Retries keep their schedule.
- **Races.** Toggling takes the workspace's webhook lock (`lockQuietWindows`), and a write
  that queues for a paused webhook takes it too and reads quiet mode again under it, as it
  does windows. A write to a webhook without a window takes no lock unless it read quiet mode
  as on, so one racing the toggle may queue its change unfolded; the worker still holds it,
  because it checks quiet mode as it claims. The worker does not take the lock: a claim
  already running when the toggle commits may still send what it picked up, as a send already
  under way would. Every claim that starts after the toggle commits sees it.
- **Shown when usable.** The app offers the toggle while the user has a webhook turned on in
  the workspace, or while quiet mode is on (so it can always be ended), and hides it from an
  older server. Offline it hides the toggle while quiet mode is off; while it is on, the
  toggle stays as a reminder that cannot be changed until the app reconnects. While it is
  on, the rail's row is amber and says On, and the phone's title carries a mark, so it is not
  left on by mistake. `webhook.test` is still sent
  at once.
- **What it holds** (THR-253). On a desktop, a mouse resting on the rail's toggle while quiet
  mode is on, or the keyboard reaching it, shows a card of what turning it off will send, in
  place of its hint: `GET /api/webhooks/quiet-mode/queued` (`webhooks/queued.ts`) lists the
  user's turned-on webhooks with their `pending` deliveries, grouped in the query by task or
  project setup. Each task is told by its key and its net changes, as its History tab tells
  them: the fold's values where they still differ from where the window began, as activity
  log items with their statuses', tags' and tasks' names, after any creation, plus its comment
  count. `held` deliveries (nothing to say) and `webhook.test` are left out, as ending quiet
  mode sends neither. Retries still send but keep their own schedule, so they are counted
  apart from what goes at once, and a task's changes come from its unattempted folds alone
  (a claimed delivery's payload holds only where a change ended). A webhook lists its five most recently
  changed subjects and counts the rest. The values are the owner's own workspace data, read
  while the delivery waits; a description is only said to be edited, and like a delivery it
  never carries a comment's text or a receiver's address. The app reads it each time the card
  opens online, keeps the last answer to show offline, and against an older server (404)
  shows the hint's words alone. While quiet mode is off the toggle keeps its plain hint: a
  window sends within minutes by itself, and the question the card answers, what ending the
  pause will send, only arises while it is paused.

### Mention webhooks

A webhook that wakes an agent for every change wakes it for every keystroke someone else
saves. An agent that is asked things in comments only needs waking when it is asked. A
webhook can therefore **follow one agent's mentions** (THR-216): `mentionAgentId`, one of the
owner's own agents in the webhook's workspace (Settings' **Agent** field).

- **Replies count as mentions** (THR-251). Someone answering the agent's comment with Reply
  is talking to it, whether or not they repeat `@Name`. A new comment that replies to one the
  agent wrote (`comments.via_agent_id`, which a merge repoints) wakes it as a mention would,
  under the same rules below. Only the reply's creation does: editing it or deleting it
  wakes nobody again, as an edit that keeps a mention does not. A reply whose target was
  deleted before it was written is a plain comment.

- **What it follows.** Only `comment.created` and `comment.updated` whose body newly
  `@mentions` the agent (`throw-mention:agent:<id>`): every agent a new comment mentions,
  and those an edit adds. A `comment.created` that replies to the agent's comment counts too
  (above). An edit that keeps a mention, such as a typo fix, an edit of a reply, a deletion,
  task and structure changes send nothing. The notice is the usual comment notice, with
  `comment.mentions` and `comment.replyToAgentId`, so receivers need nothing new. Comments on any task count, backlog
  ideas included: the webhook does not look at statuses.
- **Where.** The webhook's own project, if it has one, and the agent's projects (THR-215): a
  mention in a project the agent's scope leaves out sends nothing, as the agent could not
  read it. Nor does one while the agent is paused, since its tokens are refused.
- **Whose.** The agent's own comments never wake it, even when they mention it.
  `ignoreTokenWrites` still applies to everyone else's token writes: turn it off for agents
  to wake each other.
- **Everything else is as for any webhook.** Quiet windows (only the mentions it follows push
  its deliveries back; comments are never folded), quiet mode, the typing heartbeat (which it
  never follows), signing and the delivery policy.
- **Agents change.** Merging the agent into another (`mergeAgents`) points the webhook at the
  one it was merged into, as it does mentions. Deleting the agent deletes the webhook
  (`ON DELETE CASCADE`), as purging a project deletes a webhook limited to it, rather than
  widening it to every change.
- **Narrowing drops what no longer fits.** Changing a webhook to follow one agent's mentions,
  or to one project, deletes its waiting (unattempted, pending or held) deliveries that the new
  target would not have queued: anything but a comment notice mentioning that agent or a new
  comment's notice whose `replyToAgentId` is that agent, or a notice from another project. Retries and deliveries under way are left alone. Widening keeps
  everything waiting. The change takes the workspace's webhook lock, as writes that fold do.
- **Reading what woke it.** The agent calls `list_changes({ since, mentionedOnly: true })`
  ([ADR 0014](0014-mcp-server.md#change-feed)) for only the comments mentioning it and the
  replies to its comments.

### Agent-linked webhooks

An agent that looks after one project, such as an orchestrator, needs waking for every change
there and for anything addressed to it elsewhere. Two webhooks did this badly: one per
project and one for its mentions, each with its own quiet window, both sending when it was
mentioned inside its project, and the project's one ignoring the agent's pause and projects.
`mentionAgentId` is therefore a **link** to the agent (THR-252), with a trigger
(`agentTrigger`, `webhooks.agent_trigger`):

- **`mentions`** (the default, and every linked webhook's before THR-252): the mention
  webhook above, in its project if it has one or every project the agent reaches.
- **`project_and_mentions`**: every change in its project (which it must have), or a
  comment anywhere that newly mentions the agent or replies to its comments. The two are one
  test (`followsChange`), so a change matching both is one delivery, and they share one quiet
  window, folding, quiet mode and typing heartbeat (which it follows in its project).
- **It inherits the agent's access.** Either trigger follows only what the agent may read:
  nothing while it is paused and nothing in a project outside its scope (`agentReaches`, read
  as each change is queued), and never the agent's own writes (`viaAgentId`), project changes
  included. The server refuses a project the agent does not reach when either changes
  (create, or an update of the agent, project or trigger); a rename leaves an existing
  mismatch alone, and Settings flags it on the row and in the form.
- **The agent changes.** Narrowing its projects drops what its linked webhooks have waiting
  (unattempted, pending or held) from projects it left (`dropUnreached`), as does merging it
  into an agent that reaches fewer, in a transaction of their own after the change commits,
  under the workspace's webhook lock. A pause drops nothing: what waits is sent, so resuming
  soon loses no mention, and nothing new queues meanwhile. Deleting the agent deletes them.
- **Retargeting drops what no longer fits.** A change of a webhook's agent, project or
  trigger drops what it has waiting that the new target would not have queued, read from each
  delivery's payload (`dropUnfollowed`); widening drops nothing.
- **Compatibility.** The inventory lists `agentTriggers` and, per agent, `paused` and
  `projectIds`; the app sends `agentTrigger` only to a server that lists it. An app from before
  sends none: an update that clears a combined webhook's agent or project leaves it with
  `mentions`, a plain project webhook or the agent's mentions anywhere, which is what that app
  shows. The database keeps `project_and_mentions` to webhooks with both.
- **Settings.** The webhook form names the linked **Agent** and says it wakes that agent within
  its access. Its **Sends** field offers, once a project is chosen too, every change there with
  the agent's mentions and replies anywhere (the default) or only its mentions and replies in the
  project; without a project it states that it sends the agent's mentions and replies anywhere
  it reaches. Settings → Agents lists each agent's linked webhooks on its card, editable in
  place, and adds one already linked to it, with the agent fixed.

### Filters

Receivers differ in what they want woken for. When GitHub's status rules drive a board's
`Implementation → Review → Merging → Done`, an orchestrator may want new tasks and comments in
every status, plus moves into or out of `Next`, `Merging` or `Done`. It can skip the move from
`Implementation` to `Review` and leave GitHub links out of its kinds of change. A notification
bot on the same project may want `Review` too. Each webhook can narrow what it follows
(THR-165), so receivers and GitHub rules need no routing logic. By default a webhook
follows every kind of change in every status.

- **Kinds of change** (`changeTypes`, null for all): `created`, `moved`, `edited`, `github`,
  `deleted`, `comments` and `structure`. A task update is each kind it contains, read from its
  activity items: `moved` its status or position, `github` a GitHub pull request or issue link
  added, removed or changing state (an item for a link, not a task relation), and `edited`
  anything else (fields, tags, task relations, its parent, the trash). `created` and `deleted`
  (a purge) are the other task events, `comments` every comment event and `structure` a
  project's, status's or tag's. A change is followed when it contains a kind the webhook lists,
  and the webhook is told only of those: its `changedFields`, `statusTo` and `kind` are narrowed
  (`viewOf` in `webhooks/filters.ts`), so a webhook of moves learns of the status a GitHub rule
  set without the link that came with it.
- **Statuses** (`statusIds`, null for all, limited to one project's statuses) narrow only
  status changes (THR-293). A move counts if the task has a chosen status **before or after**
  it. A move between two other statuses drops out of the update along with its position and
  `statusTo`. If the same write also edits the title or changes a GitHub link, those parts
  still count. Standalone reorders, edits, links, comments, creations, purges and project
  setup follow the kind and source filters in every status. Deleting a status leaves its id
  stored, but the API lists only existing statuses. If all chosen statuses are gone, the
  webhook follows no status changes until edited.
- **Source** (`ignoreIntegrationWrites`, off by default): skips what GitHub's own connection
  writes, its status rules' moves and link updates (`actor.integration` `github`). A person or
  agent linking a pull request is not GitHub's write. `ignoreTokenWrites` stays as it was.
- **Agents' webhooks.** A webhook of an agent's mentions alone (`mentions`) takes no kind or
  status filter, as only comments addressed to the agent wake it; the server refuses them, and
  clears them when an update makes a webhook one (an app from before filters can retarget a
  filtered webhook). With `project_and_mentions`, the filters narrow the **project's changes**
  only: a comment that newly mentions the agent or replies to its comments wakes it whatever its
  kind, status or project, so an orchestrator can drop `Review`'s noise without missing
  `@Orchestrator`. The source filter applies to both, as `ignoreTokenWrites` does.
- **Quiet windows.** Only changes the webhook follows push back its window. An update
  folds only the fields it follows. For example, if it follows moves alone, a move and
  its undo cancel even if someone also edited the title. The first and last values of
  `fold.values.statusId` give the endpoints of the followed moves. If neither is chosen,
  the delivery and quiet mode preview omit the move and its position. The fold retains
  those values for later moves and holds the delivery only if nothing else counts. A move
  between two unchosen statuses leaves the folded update alone, so `statusTo` names the
  destination of the last followed move. The feed has the rest.
  A waiting `task.created` folds in later changes and purges whole (`completingCreation`).
  This lets a webhook following new tasks announce a task named and moved in the same
  write, even when it skips edits or that move. Typing pushes the window back for a
  waiting creation or a webhook following edits, in any status. A write reads each
  webhook's window, quiet mode and filters again under the workspace's webhook lock, so
  it never folds by a window just shortened or queues what a narrowing has just dropped.
- **Narrowing drops what no longer fits.** Each delivery stores, server-side, the kinds of change
  it announces, the two endpoints of any status change, every writer folded into it (`user`, `token`,
  `github`) and, for a comment, the agents it newly mentions or replies to (`change_types`,
  `task_status_ids`, `sources`, `addressed_agent_ids`). An update that changes the filters, or
  turns on either source toggle, drops what waits (unattempted, pending or held) that the new
  filters would not have queued, under the workspace's webhook lock as `dropUnfollowed` does for
  a retarget. A delivery stays whole while any of its kinds and any of its writers still
  pass. Only the `moved` kind needs a matching endpoint when a status changes. A rename
  folded with an excluded move keeps the delivery if edits are selected, and loses it if
  only moves are selected. Deliveries from before filters stay (their writer read from the
  payload's last actor). An agent's mentions always pass kind and status filters. A retarget
  to an agent's mentions keeps a comment edit only if the edit itself added the mention.
  The update reads the webhook under its row lock, so changing projects always clears
  the old project's status filter, even with concurrent edits.
- **Settings.** The form's **Changes** and, with a project, **Status changes** are selects of
  "Every kind of change" / "Only some kinds" and "Any status" / "Only some statuses"; narrowing
  opens chips of the kinds (all chosen, to take away) or the project's statuses (in board order,
  none chosen). **Ignore GitHub writes** sits beside **Ignore agent writes**. They are hidden for
  an agent's mentions alone. The row names any filter, for example
  `Moves, comments · Moves to or from Next, Done`.

### Delivery

A worker in the server process sends queued deliveries. A commit wakes it through
`LISTEN`/`NOTIFY`, with a 30-second poll as fallback. It claims rows with
`FOR UPDATE SKIP LOCKED` and a two-minute lease, so a crash mid-send is retried. A send
has a ten-second budget that covers resolving the name, connecting and the answer; at most
two system DNS lookups run at once, so stalled name servers cannot fill libuv's thread pool. A non-2xx answer, including a redirect, is a failure. Five
attempts are made, waiting 10 s, 30 s, 2 min and 5 min between them, and the delivery is
then marked failed. Settings shows each webhook's last outcome. Finished deliveries are
deleted after a day. The worker pauses during a restore. When the server stops, it claims nothing more, so
that what it is sending has all of the time left, and the next start sends the rest.

### Where Throw may connect

A webhook makes the server send requests to a URL its user chose, so delivery is guarded
against reaching internal services:

- Only `https://` URLs without credentials. Names and address literals are checked when
  the webhook is saved, and names again at each delivery.
- Each delivery resolves the name and refuses it if **any** answer is not allowed. The
  request connects only to the checked addresses (a pinned lookup and no pooled sockets),
  so DNS rebinding cannot swap the address in between. Redirects are not followed.
- By default only public addresses are allowed. Loopback, `0.0.0.0/8`, link-local
  (including cloud metadata at `169.254.169.254`), multicast and reserved ranges are always
  refused. RFC 1918, CGNAT (`100.64.0.0/10`), ULA and documentation ranges are private.
  IPv4-mapped and NAT64 IPv6 addresses are checked as the IPv4 address they reach.
- An operator can trust private receivers, such as a tailnet. `WEBHOOK_ALLOWED_HOSTS`
  names hosts or `*.` suffixes that may resolve to private addresses, but never to
  loopback or link-local. `WEBHOOK_ALLOWED_CIDRS` lists ranges that are always allowed.
  `WEBHOOK_ALLOW_LOOPBACK_HTTP` permits plain-HTTP loopback for automated tests and is
  refused when `NODE_ENV=production`.

### Secrets, storage and backups

Each webhook has a signing secret: `throw_whsec_` and 32 random bytes in base64url. It is
returned once, in the uncached creation or rotation response. Delivery needs the secret
itself, so it cannot be stored as a digest like MCP tokens. It is encrypted with
AES-256-GCM under a key derived with HKDF from `BETTER_AUTH_SECRET`. If that secret
changes, the stored secrets cannot be read and deliveries fail until the user makes a new
one.

`webhooks`, `webhook_deliveries` and `webhook_quiet_modes` are server-only tables: never in a shape, never
synced, with no collection or outbox format. They follow the MCP token contract of
[ADR 0011](0011-server-backups.md): backups exclude their data and a restore clears them,
even from an archive that contains them. A restore therefore removes webhooks, and the
user recreates them as they reissue MCP tokens.

### API and compatibility

`/api/webhooks` uses the app session and the `X-Throw-Protocol` gate like token
management, with `Cache-Control: no-store`: list (with the user's workspaces and active
projects), create, update (`name`, `url`, `projectId`, `ignoreTokenWrites`, `enabled`,
`quietWindowSeconds`, `mentionAgentId`: null for every change, or one of the user's agents,
`agentTrigger`, `changeTypes`, `statusIds`, `ignoreIntegrationWrites`),
delete, `POST /:id/secret` and `POST /:id/test`. Users see only their
own webhooks; others answer 404. This is an addition under
[ADR 0003](0003-api-compatibility.md): the protocol stays at 1. A new app on an older server
gets 404 and hides the Webhooks page; an older app never asks.

Quiet mode is an addition too: `GET /api/webhooks/quiet-mode?workspaceId=` answers
`{ workspaceId, quiet, since, enabledWebhooks }` and `PUT /api/webhooks/quiet-mode` with
`{ workspaceId, quiet }` sets it and answers the same, both 404 outside the workspace. An older
server answers 404 and the app offers no toggle; an older app never asks, and its webhooks
behave as before unless quiet mode was turned on elsewhere.

Mention webhooks are an addition too. The list answers `mentionTargets: true`, each webhook's
`mentionAgentId` (null for every change) and each workspace's `agents` (the user's own, for
the picker). A new app offers **Agent** and sends `mentionAgentId` only when the list says
`mentionTargets`, since an older server's strict bodies refuse it; a webhook from an older
server reads as following every change. An older app never sends the field, and leaves a
webhook's target alone when it edits other fields.

Filters are an addition too. The list answers `filters: true`, each webhook's `changeTypes`,
`statusIds` and `ignoreIntegrationWrites`, and each project's `statuses` (id, name, category, in
board order). A new app shows and sends them only when the list says `filters`, since an older
server's strict bodies refuse them; a webhook from an older server reads as following everything.
An older app never sends them and leaves them alone when it edits other fields, apart from what a
retarget clears (above).

THR-293 changes delivery on the server. Existing filters keep their status ids and can receive
more notices, including comments and GitHub link changes in unchosen statuses. Clients and
receivers use the same requests, responses and payloads with protocol 1. An older client on
a newer server gets the new delivery rule. A newer client on an older server still gets the
old rule, which checks the task's status for every change, until the server is upgraded.

The typing heartbeat is also an addition: an older server answers 404, which the app ignores,
and an older app never sends it.

Quiet windows are a compatible addition too. Requests leave `quietWindowSeconds` out by
default and the server reads a missing value as 0 on create and unchanged on update, so an
older app keeps working. The list answers `quietWindow: true`. A new app shows the control,
and sends the field, only when it does: create and update bodies are strict, so an older
server would refuse it. A webhook from an older server reads as 0.

Agents with Full access can list webhooks and change their name, filters, quiet window and whether
they are on over MCP (THR-332). [ADR 0014](0014-mcp-server.md#webhook-and-agent-settings) has the
limits. Creating, deleting, testing and retargeting a webhook, its address and secret, and quiet
mode stay in Settings alone. The list answers each webhook's `agentChanges`, the latest changes
agents made with their old values. An older app ignores it, and a new one reads its absence as
none.

## Consequences

- Receivers must verify signatures and deduplicate by delivery ID. Ordering between
  deliveries is not guaranteed; the change feed is ordered.
- Every announced write runs one indexed query for the workspace's webhooks. A move's
  activity item supplies both status ids. For webhooks with a quiet window the write also
  takes the workspace's webhook lock, pushes back pending deliveries and folds changes by
  task or project. A typing heartbeat that finds something waiting takes the same lock.
- A quiet window has no upper bound on waiting while changes keep coming: a board that is
  edited continuously, on any task, is announced once all editing pauses, and so is a
  description typed for a long time before it is saved. The change feed
  has every change meanwhile.
- While quiet mode is on, every announced write that its webhooks follow takes the
  workspace's webhook lock, as quiet windows do, including writes for webhooks with no
  window: task and structure changes fold, and comments stay deliveries of their own. Each
  claim also checks the paused webhooks. Turning quiet mode off takes the lock
  once and updates every waiting delivery of those webhooks.
- Quiet mode has no time limit: deliveries wait as long as it is on (folded, so one per task
  or project). Held deliveries are still cleared after a day; pending ones are not.
- The worker runs in the single supported server process. Multiple instances would share
  the queue safely through `SKIP LOCKED`, but each would need its own `LISTEN`.
