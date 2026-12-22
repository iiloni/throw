# 0017 — GitHub integration

Status: accepted (2026-11-26) for the connection and inbound webhooks (THR-122), links
(THR-123), their cards in the app (THR-124), status rules (THR-125), release bindings
(THR-126) and the history backfill (THR-167); amended (2026-12-09) for workspace connections
shared by projects (THR-233) and their settings, link picker and release names in the app
(THR-234), amended (2026-12-18) for pull request snapshots on manual attachment
(THR-298), and amended (2026-12-19) for finding pull requests and issues in the link picker
and issue snapshots (THR-175).

## Context

Work tracked in Throw usually happens in a GitHub repository: a task becomes a branch, a pull
request and, later, part of a release. Today a person copies links by hand and moves the
card when the pull request merges. The GitHub integration (THR-86) lets a project follow one
repository so tasks can show and follow that work. It is built in parts:

| Part | What it adds |
| --- | --- |
| THR-122 | A project's connection to a repository, its encrypted secrets, and a signed inbound webhook receiver with a dispatcher. |
| THR-123 | Synced pull request and issue links on tasks, discovered from titles and PR head branches, with MCP tools to manage them. |
| THR-124 | Pull request and issue cards in the task pane and a quiet mark on board cards. |
| THR-125 | Per-project status changes on pull request and issue events, which the project opts into. |
| THR-126 | Tasks bound to the releases and tags that shipped them. |
| THR-167 | A one-time import of the pull requests and releases from before the connection. |
| THR-233 | Connections that belong to the workspace, one per repository, which any number of its projects follow; status rules that belong to the project. |
| THR-234 | The workspace's GitHub settings, a project's several repositories in its settings, and linking and release names across them. |
| THR-298 | A snapshot of a manually attached pull request, even without a webhook or a key on GitHub. |
| THR-175 | Recent and searched pull requests and issues in the link picker, read from GitHub with the token, and issue snapshots on attachment. |

Throw is self-hosted, often on a home server behind a tunnel, so the integration must work
without a public GitHub App registered for each server.

## Decision

**A workspace connects a repository once, and its projects opt in by following it. GitHub
pushes signed webhooks to Throw; Throw verifies each one before anything reads it.** A connection is the only way GitHub
webhooks enter Throw. Members can also record releases and correct bindings manually in a disconnected project.

### The connection

`github_connections` holds one row per workspace and repository (unique on `workspace_id` and
`lower(repository)`): the repository as `owner/repo`, the access mode, an on/off switch, the
inbound URL's token, the encrypted webhook secret, an optional encrypted access token and the
last delivery's outcome. It belongs to the workspace: any member manages it ([ADR
0004](0004-workspace-membership.md)), and `created_by` only records who made it. Deleting the
workspace deletes it.

A project follows any number of its workspace's connections through
`project_github_connections` (one row per project and connection). Both of its foreign keys
carry the workspace (`(project_id, workspace_id)` and `(connection_id, workspace_id)`), so a
project can only follow its own workspace's connections. Purging the project or deleting the
connection removes the binding; purging a project leaves the connection to the workspace. A
project in the trash keeps its bindings, but deliveries skip it.

Before THR-233 a connection belonged to one project, and two projects that followed one
repository each had a webhook. Migration `0033` keeps every live connection working: each
project is bound to its own connection, with its URL, secret, token, switch and last delivery
unchanged, and its rules move to the project. Where projects of one workspace had connected the
same repository, they now share one connection, chosen in order: the one that is on, that holds
a token, that GitHub last delivered to, the newest. It takes a token from another of the group
if it had none, and their delivery receipts and signals (`ON CONFLICT DO NOTHING`); the others
are deleted, and their webhooks on GitHub answer 404 until they are removed there. Their
projects then follow the kept connection, even one whose own connection was off.

Access modes:

- `webhook` (the default): GitHub sends webhooks and Throw never calls GitHub. Enough for
  linking and status changes, which read what the webhooks carry.
- `token`: the connection also keeps a personal access token for features that read from
  GitHub (fetching a pull request's current state, back-filling links). Throw stores it
  encrypted and never returns it. Responses say only `hasToken`. Manual PR links, release
  bindings and the history backfill call GitHub with it.
- A GitHub App mode is left for later: it would add an `app` mode with an installation ID
  and the app's key, so a server could connect many repositories without personal tokens.
  The `auth_mode` check constraint lists the modes, so adding one is a migration.

Repository names are entered as `owner/repo` or any address GitHub shows for the repository,
normalised by `parseGithubRepository` in `@throw/shared`. Projects that follow the same
repository share its one webhook; another workspace connects it with its own.

### Secrets and where they live

Each connection has a webhook secret, `throw_ghsec_` and 32 random bytes in base64url,
which the person pastes into the webhook's Secret field on GitHub. Throw makes it; it is
returned once, in the uncached creation or rotation response, and never again. Verifying a
delivery needs the secret itself, so it is stored as outbound webhooks store theirs
([ADR 0015](0015-webhooks.md)): AES-256-GCM under a key derived with HKDF from
`BETTER_AUTH_SECRET`. The GitHub key has its own salt and label, so it never opens outbound
webhooks' secrets, nor theirs its own. The access token is encrypted under the same GitHub
key. If `BETTER_AUTH_SECRET` changes, deliveries fail with a message asking for a new secret,
and a token must be pasted again.

The inbound URL is `/api/integrations/github/webhooks/<token>`, on the server's public URL
(`BETTER_AUTH_URL`), where the token is 24 random bytes. The token finds the connection; it
is not what proves the sender, so the URL can be shown again. The request log replaces it
with `redacted`. A person can move the webhook to a new URL, and the old one stops answering.

`github_connections`, `github_deliveries`, `project_github_connections` and
`project_github_settings` are server-only: never in a shape, never synced, no collection or
outbox format. Like MCP tokens and outbound webhooks
([ADR 0011](0011-server-backups.md)), backups exclude their data and a restore clears them,
even from an archive that contains them. After a restore, connections are made again, projects
bound and rules chosen, and the webhook on GitHub is updated with the new URL and secret. Data that later parts derive from
deliveries (links on tasks, release bindings) is ordinary synced data and is backed up.

### Receiving a delivery

GitHub sends no session and no `X-Throw-Protocol`, so the receiver is mounted before the
session and protocol middleware, with its own 25 MB body limit (GitHub's cap). In order:

1. A malformed or unknown token is answered 404 before the body is read.
2. The raw body is read and `X-Hub-Signature-256` is checked: `sha256=` and the hex
   HMAC-SHA256 of the exact bytes, keyed by the secret, compared with
   `crypto.timingSafeEqual`. A missing or wrong signature is 401.
3. `X-GitHub-Event` and `X-GitHub-Delivery` must be present and well formed (400).
4. The body must be a JSON object, sent as JSON or as the `payload` field of a form (400).
5. `repository.full_name` must name the connected repository, compared without regard to
   case (422). An organization's or app's webhook, whose ping names no repository, is refused.
6. A connection that is off, or that no project outside the trash follows, records the
   delivery as ignored and answers 202 without claiming it, so a redelivery after it is back on
   is used.
7. Otherwise, in one transaction, the projects that follow the repository are locked `SHARE`
   in id order and then the connection `NO KEY UPDATE`; step 6 is checked again under those
   locks. The delivery ID is inserted into `github_deliveries` (`ON CONFLICT DO NOTHING`), the
   event is dispatched to each active project in id order and the outcome recorded: `ok` when
   any project used it. An ID seen
   before answers 200 `{ duplicate: true }` without dispatching; a concurrent delivery of the
   same ID waits for the first transaction and then finds it. A handler that throws rolls
   the transaction back, so the ID stays unclaimed and GitHub's redelivery is handled.

Each answer and refusal updates the connection's last delivery: time, delivery ID, event,
`ok` / `ignored` / `error` and a short detail. Project settings show it, so a person setting
up the webhook sees GitHub's ping arrive, or why it was refused. Someone who knows the URL but
not the secret can only overwrite that record with a refusal. Payloads are never logged or
stored by the receiver; a failure logs the delivery ID, event and error message.

Delivery IDs are kept for seven days and pruned per connection as deliveries arrive. GitHub
redelivers on request for three days.

### The dispatcher

`githubHandlers` in `apps/server/src/github/dispatch.ts` maps an event name to a handler.
`dispatchGithubEvent` calls it once per project that follows the repository, in project id
order. A handler gets the transaction and `{ connection, event, deliveryId, payload }`, where
`connection.projectId` is that project, validates
what it reads with Zod and returns `ok` or `ignored` with a reason. A ping records the receipt. Pull request and issue deliveries link active tasks whose
project key and number appear in the item title or the PR head branch name. Subsequent deliveries
refresh existing links even if neither field names the task. When a push identifies an already
linked open PR by branch and tip, it can link additional tasks named in that branch. Task
references in PR descriptions, issue bodies and push commit messages do not create links.
Reviews summarize the latest decision per reviewer. Check runs and suites summarize the
current PR head, with individual runs replacing their suite count as they arrive.
Cancelled and stale checks contribute no counts. A cancelled or stale suite also clears its
pending jobs from the summary, while keeping any completed successes and failures.
For GitHub Actions, `workflow_run` deliveries identify a suite's workflow and run number.
Once a newer run of that workflow has checks for the same head, the summary omits the
earlier suite in full. The server keeps its records so late deliveries are treated the same
as receipt replay. GitHub Actions workflows share an App ID and can share job names, so
a subscription limited to check events can filter cancelled jobs but keeps suites independent.

`task_github_links` belongs to the task and survives a disconnect or backup/restore.
The membership-filtered `task-github-links` shape exposes card metadata, including counts.
Bootstrap advertises the optional `githubTaskLinks` capability. Devices load cached rows
independently and start the remote stream once the server advertises support.
The per-reviewer and per-check records used for aggregation stay on the server. The new
read-only collection has its own SQLite schema version 1 and requires no outbox migration.
Link additions, removals and state changes use the existing protocol-1 relations history
format, with the repository, number and state in its display names. A delivery that adds a link or changes its state
records GitHub as its source and emits a task update webhook. Its actor uses the existing
machine actor kind (`token`), the display name GitHub and an additive `integration: github`
marker. Reviews, checks and other metadata-only refreshes update the synced link quietly.
The receiver keeps normalized review and check signals with their seven-day delivery
receipts. A newly linked PR or a change of head reconciles earlier signals in the same
transaction. Raw webhook bodies never enter these receipts. A signal is stored once per
connection, on its delivery's receipt, however many projects follow the repository.

`POST /api/integrations/github/tasks/:taskId/links` takes a GitHub PR or issue URL,
plus optional title and state. The active task's project must follow an enabled connection
to that repository. `DELETE …/links/:linkId` also works after disconnect. Both operations
return a transaction ID, null on a no-op. MCP exposes the same writes as `link_github` and
`unlink_github`, and `get_task.githubLinks` returns the public rows.

### Pull request snapshots on attachment (THR-298)

With a readable token, each manual PR attachment reads just that PR from GitHub. The server
checks membership, the active task and the project's binding first. MCP also requires
Contributor or Full access to that project. Outside the transaction, Throw sends one GET
to `https://api.github.com/repos/{repository}/pulls/{number}` using the stored repository
and the parsed number. It waits up to five seconds and follows no redirects. The write checks
the task and binding again under lock. A changed token, replaced binding or concurrent
removal of the link being refreshed requires a retry.

Throw uses the same title, state, branch, head and merge information as the history import.
The newest GitHub update known in the project wins, with stored data winning ties. Reviews
and checks come from existing signals, with checks matched to the head. An issue (THR-175) is
read the same way from `…/issues/{number}`, which needs the token's optional Issues: Read; an
answer that is a pull request, or a refusal, is no snapshot. A missing or unreadable token or
an unsuccessful lookup keeps the old behavior. An existing link
stays as it is. A new one takes the project's known details, then any supplied title and
state, defaulting to `owner/repo#number` and open.

Only the requested task gets the link. Its creation records the caller's usual history and
outbound notification once. A newer snapshot refreshes the same row quietly. It never runs
status rules, scans for task keys, fetches other items or edits GitHub. No background job
refreshes it. The same public fields work on protocol 1, and older servers still accept the
same input with the earlier fallback behavior.

### Finding pull requests and issues (THR-175)

Throw stores only linked items, so the link picker asks GitHub for the rest: `GET
/api/integrations/github/projects/:projectId/items` (`github/items.ts`), for a member of the
project's workspace (404 otherwise), over the repositories the project follows whose
connection is on. With no query it lists each repository's most recently updated items
(`…/issues?state=all&sort=updated`, 30 a repository); `q` searches with GitHub's
`/search/issues`, `repo:` added by Throw after removing any `repo:`, `org:`, `user:` or
`owner:` qualifier from the text (text that was only those asks nothing) and trimming it to
GitHub's 256 characters, and every result outside the repository dropped; `number`
reads `…/issues/{number}`, then `…/pulls/{number}`, optionally in one `repo`. Answers carry
each item's repository, kind, number, address, title, state (draft and merged told apart) and
last update, open ones first, and are never stored.

A repository GitHub does not fully answer for is a gap, never an error, so pasting keeps
working: `token` (webhook mode or no readable token), `limited` (its rate limit), `unavailable`
(refused, unreachable or unreadable) or `issues`. Listing and reading issues need the token's
Issues: Read, which the guidance makes optional: without it (403 or 404), recent items fall
back to `…/pulls?state=all&sort=updated` and say `issues`, a number tries pull requests only
(once the list was refused, an issue's 404 counts as the permission too),
and search, which needs no permission but finds only what the token can read, says `issues`
once the token has been found unable to. A client reads a reason a later server adds as
`unavailable`.

Search allows a token about thirty requests a minute, so the server keeps each answer a
minute per connection, token and question (sharing one request among callers in flight;
a number GitHub has nothing for is not kept, since it may be opened any moment), and after a
rate limit asks nothing with that token's search or core API until GitHub's `Retry-After`, or
a minute, has passed, still serving the answers it kept. Each request reads GitHub with the same limits,
deadlines and refusals as the history import (`GithubApi`) and never follows a redirect. The
route is additive on protocol 1: an older server answers 404, and the app goes on as before.

### In the app (THR-124)

The task pane lists a task's links with its relations: in the Links tab on phones and narrow
panes, and in the side column of a wide desktop pane ([ADR 0012](0012-task-side-column.md)),
which a task with only GitHub links also opens. Each item is a row that opens GitHub in a new
tab: its kind and state icon, number, repository, title, a state pill (`Draft`, `Open`,
`Merged`, `Closed`), and a pull request's review decision and check counts. The head branch
is kept for linking but not shown: beside the title it is noise, and gone once merged. Rows
update in place as deliveries sync. Removing one hides it at once on every surface and brings
it back if the server refuses; adding cannot be optimistic, since the server builds the row.

Linking by hand has its own picker, Link to GitHub, apart from the relation picker, which
links tasks only. Since THR-175 it opens on the followed repositories' recently updated pull
requests and issues, open ones first and at most twelve, above the releases, each with its
state icon, title, kind and number (and repository when there are several), one already linked
to the task marked Linked and not offered. Typing filters those at once and then adds GitHub's
search results, asked once typing pauses and kept a minute on the device (a number GitHub has
nothing for, five seconds). A number or address
names one item, which shows as GitHub has it (while asking, the picker says so; an address is
offered at once and filled in); where GitHub could not say (no token, the issues permission,
its rate limit, an older server) the picker offers it as typed, as below, and where GitHub says
there is none, says so. A note says when no repository's GitHub is answering, and a search
GitHub did not run says so rather than that nothing matches. It opens beside Link a task (in the Links tab, the side column and the dock's
More panel) while the project follows a repository that is on (asked of `GET
…/projects/:projectId` once a minute per project while a picker or pane is open) or has any
recorded release. Its one field takes a pull request's or issue's address (any of its pages)
from any repository the project follows and has on, `owner/repo#123`, `repo#123` (each followed
repository of that name), or `#123`, which offers the kind the project's other links know that
number as, or both. With several repositories, `#123` offers each of them, those where the number
is known first, and every offer names its repository; one repository keeps the bare `#123`. An
item from another repository or already linked says why it cannot be added. Otherwise the field
searches the project's releases, newest first with their qualifier; picking one binds the task
to it or takes it out, shown at once and put back if the server refuses, and the picker stays
open. A release pill has its own remove button. A project without a connection, a connection
that is off or an older server (404) offers releases only and says so, since bindings need no
connection; a device offline can read the picker but change nothing. A 409 when linking forgets
that repository and asks again, so its offer goes away. Removal is offered whether or not the project is still
connected.

A release is named by its tag. Where one project's releases (with, in the picker, the
repositories it follows) span more than one repository, release pills, picker options and the
boards' Release filter add the repository: its name alone, or `owner/repo` when two repositories
in view share a name, since a tag such as `v1.0.0` can then be two releases. A project with one
repository stays quiet, and on the workspace board the project's icon already tells projects
apart.

A board card shows its most relevant pull request (open, then draft, merged and closed, then
the newest) as a quiet `#number` beside its identifier, with `+n` for others, tinted by state:
open green, draft gray, merged violet, closed red, and an open or draft one with failing checks
red. Issues stay in the task pane. With a mouse the mark is a link to that pull request, outside
the card's press (`data-no-drag`), and lingering on or focusing it opens a glass preview of each
pull request with its review and checks. A touch screen and a card's drag copy show the
mark alone. The boundaries supply links through `TaskPullRequestsContext`; the prototype has
none.


### Settings in the app (THR-234)

Settings → GitHub (`/w/:workspaceId/github`) is the workspace's page, listed once its server
answers the workspace route (an older one answers 404 and the page is not listed). Each
repository shows its access (Edit changes the name, access and token), its switch, the last
delivery, the webhook's values behind Show (with New secret and New URL), the projects that
follow it, and Delete, which names them. Connecting one there takes the projects to bind at once
and shows its webhook and secret once, as a project did before.

A project's GitHub page lists the repositories it follows in the order it followed them, each
with the same rows (its changes reach every project that follows it, which the page says) and
its own history sync, and Stop following, which leaves it to the workspace. The status rules
follow, once for all of them. Then what it can follow next, kept apart so nothing on screen is
ignored: a repository the workspace already connects is followed in one tap, with no access to
choose since that is the workspace's; Connect a new repository opens its own form, with access
and token, which connects it to the workspace, binds the project and shows the secret once. A
repository the workspace has is refused in that form with a pointer to the list. Against a server
older than THR-233 (no `connections` in the answer) the page shows the one repository through
the project's own routes, with Disconnect as before, and offers no second.


Status rules (THR-125) are the first automatic writes that change a task's own fields: links
are the task's GitHub data, and a rule moves the task itself. They are opt-in
per project and per rule, run only on a verified delivery, and are recorded as the
integration's. A project holds five rules, shared by every repository it follows, each a
target status or off (null, the default):

| Rule | Fires when a delivery… |
| --- | --- |
| `prDraftOpened` | opens, reopens or converts a linked pull request to a draft (`opened`, `reopened`, `converted_to_draft`). |
| `prReadyForReview` | opens or reopens a linked pull request ready for review, or takes it out of draft (`ready_for_review`). |
| `prMerged` | closes the task's last open pull request, when it or another of the task's pull requests merged. |
| `prClosed` | closes the task's last open pull request, when none of them merged. |
| `issueClosed` | closes the task's last open linked issue. |

The rules are five nullable columns on `project_github_settings` (one row per project), each a
foreign key to `statuses` with `ON DELETE SET NULL`: deleting a status turns off the rules that
named it. `PATCH …/projects/:projectId/status-rules`, and `PATCH …/projects/:projectId` while
the project follows a repository, take a partial object where null turns a rule off and a rule
left out keeps its status. Every target must be a status of the project, which must not be in
the trash, or the request is refused with 400; the statuses are held (`KEY SHARE`) until the
write commits. The project's GitHub view returns all five as `statusRules`, and each
connection in it carries them too. The rules stay server-only: a restore clears them.

A rule runs inside `handleItem`'s transaction, after the delivery's links are written, for
each active task the delivery links or refreshes:

- **Only on a change of state.** The delivery's `action` must be one that changes the item's
  state (`opened`, `reopened`, `ready_for_review`, `converted_to_draft`, `closed`; an issue's
  `reopened` and `closed`), the resulting state must be the rule's, and it must differ from the
  link's server-only `ruleState` (the state the last such delivery left it in, null until one
  arrives) or from the state the link showed before the delivery. The second keeps a close
  that GitHub sends before the `reopened` it follows, once `labeled` has shown the item open
  again. An `edited` title, a `synchronize` push, labels, reviews and checks never move a
  task, even when they first link it, and they leave `ruleState` alone. GitHub does not order
  its deliveries, and `gh pr create --label …` routinely sends `labeled` or `assigned` before
  `opened`; that `opened` still fires its rule, because it is the first state-changing delivery
  the link has had. An `opened` only ever fires first: once any state has been answered, a late
  or repeated one moves nothing and leaves the link's state as it is, so it never pulls a task
  back from where `ready_for_review` put it, nor clears a merge it already shows. A delivery
  older than the item's newest report on any task's link (`updated_at` before its
  `sourceUpdatedAt`) writes nothing and links no new task. While that newest report still shows
  the delivery's state, its change of state is still answered on the links that show it, since
  the delivery that linked first may have reported a later update. A second notice of the same
  state finds nothing to answer.
- **Several pull requests move a task together.** A merge or close moves it only when no
  other pull request of the task is open or a draft, and counts as merged when any of them
  merged; so merging one of two leaves the task where it is until the other closes. A new
  draft does not pull a task back while another of its pull requests is ready for review.
  Issues follow the same last-one-closes rule among the task's issues. A manual link counts
  with the state it shows.
- **As a move on the board.** A task already in the target status, a trashed task or one
  under a trashed parent is left alone; a target that is no longer the project's is skipped.
  Entering a closed category stamps `closedAt`, leaving one clears it, and moving between
  closed statuses keeps it. A top-level task moved to an open lane takes the top of that
  lane; one moved to a closed lane keeps its position (the closed zone sorts by closing time),
  and a subtask keeps its place among its siblings.
- **Completing a parent.** A rule that closes a subtask completes its parent as any write does
  (docs/data-model.md, "Parent completion"), once per delivery however many of its subtasks it
  closes. A parent the delivery's own rule moved keeps that status. The completion is
  GitHub's, in the parent's one record for the delivery.
- **One record per task and delivery.** The link change and the status change go into one
  history entry (`viaTokenName` GitHub, no user) and one `task.updated` webhook whose actor is
  `{ kind: 'token', viaTokenName: 'GitHub', integration: 'github' }`, with `statusTo` and the
  lane position in its values. Outbound webhooks only notify external receivers; nothing in
  Throw sends to GitHub, so a rule cannot feed back into a delivery.

Deliveries for one connection already take turns on its row, which the receiver locks
`NO KEY UPDATE` before handling, so rules choose lane positions one delivery at a time. A project
that follows two repositories can take deliveries of both at once; each holds the project
`SHARE` and its tasks `NO KEY UPDATE`, so they still take turns on the tasks they share.
`handleItem` locks the task rows it reads `NO KEY UPDATE` too, with their parents while any rule
is on, in id order, so a rule's move
and a device's write to the same task take turns; push deliveries, which never move a task,
keep `SHARE`. A delivery's projects are handled one after another in id order, so two
deliveries that reach the same projects take their projects, tasks and parents in one order. A
manual link takes the project, the connection and then its task, as a delivery does. A rule re-reads a subtask's parent under `KEY SHARE` and leaves the subtask
alone if the parent was trashed meanwhile. Deleting a status locks the project, which the
delivery holds `SHARE` first, so a delete and a delivery also take turns, as do a delete and
a rules update, which takes the project's `SHARE` before its settings.

Older servers do not return `statusRules`, and the app offers no rules then. An older app
ignores the field. The protocol stays at 1.

### API and compatibility

Every route uses the app session and the protocol gate, with `Cache-Control: no-store`, and
answers 404 for a workspace, project or connection outside the user's workspaces. Request and
response schemas are in `packages/shared/src/github.ts`.

The workspace's connections, under `/api/integrations/github/workspaces/:workspaceId/connections`:
`GET` (the list, each with its `projectIds`), `POST` (`repository`, `authMode`, `token` and
`projectIds` to bind at once; 409 when the workspace connects the repository already), and per
connection `GET`, `PATCH` (`repository`, `authMode`, `token`, `enabled`; a token implies
`token` mode and `webhook` mode forgets it), `DELETE`, `POST …/secret` and `POST …/url`.

A project's side, under `/api/integrations/github/projects/:projectId`: `PUT` and `DELETE
…/connections/:connectionId` bind and unbind (binding twice changes nothing), `PATCH
…/status-rules` changes the rules, and `POST …/connections/:connectionId/backfill` imports one
repository's history.

The routes from before THR-233 keep working for apps that know one repository. `GET` answers
`connection`, the repository the project followed first (with an additive `id`), beside the
additive `connections` and `statusRules`. `POST` binds the project to the workspace's
connection to the repository, made then with its secret returned once, or the existing one
with `secret: null` (a token given replaces its token); 409 when the project follows a
repository already. `PATCH`, `POST …/secret`, `POST …/url` and `POST …/backfill` act on the
first connection, for every project that follows it. `DELETE` unbinds it; a connection no
project follows any more is deleted, so its URL stops answering, and a project left with none
forgets its rules.

The new routes and fields are additions under [ADR 0003](0003-api-compatibility.md). A new
app on an older server gets 404 and does not list the GitHub page; an older app never asks
for the new routes.

One answer is not compatible: an older app connecting a project to a repository its
workspace already connects gets `secret: null` where it expects a string, and shows an error.
The protocol stays at 1 regardless. Raising it would lock every installed app out of the
whole server for this one case, which an older server answered with a second connection and
a new webhook, and whose failure is only the message: the connect is an online request, never
queued in the outbox, it has succeeded, and the page shows the project connected after a
reload, without a secret to copy because GitHub already has the connection's webhook. Updating
the app removes the message; nothing needs upgrading in any order.

## Consequences

- A server must be reachable from GitHub for webhooks to arrive. A home server behind a
  tunnel works; one only on a private network does not.
- Automatic updates need one webhook on GitHub per repository and workspace, however many
  projects follow it. Manual PR snapshots need no inbound webhook.
- A connection's switch, token and secret are shared: turning it off stops it for every project
  that follows it. A project stops following with its binding.
- A restore disconnects every repository. Reconnecting means a new URL and secret on GitHub.
- A changed `BETTER_AUTH_SECRET` breaks every connection until its secret is rotated.

### Releases and tags (THR-126)

A release belongs to a project, keyed by repository and case-sensitive tag name.
A lightweight tag push records a published tag at the repository push time (receipt time
if absent). The server remembers the last source push time per project, repository and tag,
including deleted tags. Older pushes are ignored. For tied or missing times, a subsequent
push advances the tag only if its before SHA matches the observed target. A release for the same tag takes over that row and keeps its ID. Deleting the
release removes its bindings. If a tag push was observed and that tag still exists, the row
reverts to a tag at its last observed commit with a null publication date. It remains visible
but no longer counts as shipped, including after subsequent tag updates. Unpublishing retains the bindings but stops counting them as
shipped. Published prereleases count as shipped. Disconnect and restore preserve both tables.

On publication Throw binds active tasks whose linked PRs merged in this repo after the
previous publication and through the new publication time. Tasks already bound to a published
release in this repo are skipped. In token mode Throw checks candidate merge SHAs against
the tag using GitHub compare. An unavailable comparison falls back to the time window.
This is a snapshot of known merges at delivery time. Members can correct historical or
out-of-order imports manually. Release metadata and bindings sync quietly without task
history entries or outbound notifications.

Protocol 1 advertises `githubReleases`. The read-only `github-releases` and
`task-github-releases` shapes use workspace membership and independent persisted collections.
Under `/api/integrations/github/projects/:projectId/releases`, GET lists releases and POST
records a manual release. PUT or DELETE at `/:releaseId/tasks/:taskId` binds or unbinds a task
of that project. Manual records work without a connection. MCP exposes `list_github_releases`,
`bind_task_release`, `unbind_task_release` and `get_task.githubReleases`. Use `list_tasks`
with `release` (tag name or UUID) or `unreleased: true` for merged tasks awaiting publication.
The app reads the same rule: a task pane leads its GitHub links with its release pills, or
Merged · unreleased, and the boards' Release filter chooses Unreleased or any listed release
(THR-146).

### History backfill (THR-167)

Webhooks only tell Throw what happens after a project connects. `POST
/api/integrations/github/projects/:projectId/connections/:connectionId/backfill` reads what came
before into one project from one repository it follows, with the connection's token (`POST
…/projects/:projectId/backfill` reads the repository the project followed first): past pull requests as task links, past releases, and which release first
shipped each task. A member runs it when they want; nothing runs it for them. It adds and
refreshes, never deletes, and running it again over the same history changes nothing.

**It is not an event.** Nothing just happened on GitHub, so no status rule runs, no task
moves, no history entry is written and no outbound webhook is queued, for links as for
releases. Devices get the rows through the existing shapes.

It needs an active project of the member's workspaces (404) that follows the connection (404,
or 422 when the older route finds none), a connection with a readable token (422) that is on
(409). One import runs at a time per project and connection (409), tracked in the
server's memory: the server is one process, and two imports would only repeat work. GitHub
refusing the token or the repository is 422, its rate limit 429 with `Retry-After` when GitHub
gives one, and an unreachable or failing GitHub 502; a 401 would read as Throw's own session.
A moved repository is reported rather than followed, as the token goes to GitHub alone.

The answer counts `prsScanned`, `linksAdded`, `linksUpdated` (links that now show something
else, so not those where only the update time or head commit moved), `releasesSynced` (added
or changed), `bindingsAdded`, and says `truncated` when GitHub held more than was read. A
connection's metadata has `canBackfill`: whether it is on and holds a token. It is absent from
older servers, which answer the route with 404, so the app offers the import only where it
exists. The protocol stays at 1.

**Bounds.** Five pages of 100 pull requests, the most recently updated first, and three of
releases. Reading stops after 60 seconds and each request after 10. Both lists are read before
anything is written: a failure on a first page changes nothing, and one on a later page keeps
what was read as `truncated`. GitHub is never read inside a transaction. Writes go in batches
of 50 pull requests, each holding the project and connection as a delivery does, and stop with
409 if the connection was changed, turned off or removed, or the project unbound, meanwhile. A batch already written
stays, and the next run finishes the work.

**Links.** A pull request links the active tasks its head branch or title names, and
refreshes those already linked to it, with the fields a delivery writes (`itemMetadata` and
`writeLink` in `github/linkEvents.ts`). A pull request some link knows from a later update is
skipped. A link a member removed comes back while the pull request still names the task, as it
does on the next delivery.

**Releases.** A release takes over the row of its tag, keeping its ID and bindings: a `tag`
row keeps its commit as `observedTagSha`, so deleting the release restores the tag, and a
`manual` row keeps its name if GitHub has none. A draft does not replace a tag or manual row
that counts as shipped, and of several releases naming one tag the published one counts. A row
written since the read began is left alone.

**Bindings.** The walk goes through the project's published `release` and `tag` rows from the
oldest and binds each task with a merged pull request to the first one that contains it:

1. Each release is compared with the one before it (`compare/<previous>...<tag>`), one request
   for all it added. A merge commit in the range, or the task's key in a commit subject there
   (a rewritten or backported commit), binds it as `ancestry`. A commit missing from a whole
   range is not in it, whatever the dates say.
2. The first release has nothing to compare with, and GitHub lists at most 250 commits. There,
   or when the comparison fails, the remaining merge commits are checked one by one
   (`containsMerge`), the latest merges first, for at most 60 checks a run and until three of
   one tag go unanswered.
3. What is still unknown goes by the time window a delivery uses, as `window`. That includes
   what the 60 seconds left unasked, as a delivery's own deadline does. A rate limit instead
   ends the walk: a binding by time would stand for good, so the bindings found by then are
   kept, the answer is 429 and the next run goes on from them.

Releases no open task merged before are not compared, so a second run asks GitHub little more
than the two lists. A task that a published release of the repository already holds is left
alone, whether a member, a delivery or an earlier run bound it, so corrections stand. A
binding a member removed comes back if it was the task's only one. Releases recorded by hand
are not walked: their tasks are the ones a member chose. When the release list is cut short,
nothing is bound up to the oldest release read, as an earlier one may have shipped it.
A pull request list cut short does not hold bindings back. A task can then miss an older pull
request that an earlier release shipped, and is bound to a release that holds a later one. Left
unbound, its next release delivery would bind it by ancestry to a release later still, and no
further import could read the missing part. A member can correct the binding.
