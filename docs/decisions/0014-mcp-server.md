# 0014 — MCP access to Throw

Status: accepted (2026-11-20)

## Context

An agent can use a Throw project as its work queue. It reads the project's statuses,
creates a task per item, links PRs in descriptions, posts progress in comments and adds
subtasks for stacked work. The owner follows and manages that work on the same board as
their device edits.

## Opt-in and credentials

MCP is Throw's first opt-in integration. The account holder starts work in an external
agent and gives it a credential that acts under their authority. Throw starts with no
usable MCP credentials. Changes carry the credential's name back to the task, and Throw
runs no scheduled agent jobs or task rules.

**Each token grants read, task-write and board structure access to one workspace,** which its
agent's access tier and projects can narrow (below). This is the scope of a
Throw board and keeps a client working on one queue from reaching unrelated work. A client
that needs another workspace uses another token. `list_workspaces` returns the one
workspace the credential can reach. Every MCP query intersects the token's scope with
the owner's current `memberWorkspaces` membership, even for lookups by UUID. Removal from
the workspace ends access. An inaccessible resource is treated as missing. A server
admin's token has the same workspace and tool limits as any other token.

**Manage credentials in Settings.** `/settings/mcp` uses `SettingsLayout` and
`ManagementSurface` for creation and revocation on both layouts. A signed-in user names
the token, selects a workspace they belong to and sees the secret once. They can list
and revoke their own tokens, including tokens for workspaces they have since left. Tokens
last until revoked. Revocation takes effect on the next request and a request already
authorized can finish. Deleting the account or workspace removes its credentials.

**Own a small server-only table.** Store the owner, workspace, display name, creation time,
token ID and a unique SHA-256 digest. Generate a token with the `throw_mcp_` prefix followed by
32 cryptographically random bytes encoded as base64url. A request presents the secret
only in `Authorization: Bearer …`. The static-token verifier checks this digest on each request. Never return the digest or sync token rows. The Settings
API reads metadata and returns the raw token only in the uncached creation response.
`PATCH /api/mcp-tokens/:id` renames one of the user's static tokens (never an OAuth grant)
with the creation name rules. The verifier reads the name on each request, so later writes
carry the new `viaTokenName` while history keeps the name it was written under. The token list
says `canRename`, and Settings offers Rename only where it is true. A rename names the
token's machine and leaves its agent as it is (THR-201); see `docs/data-model.md`, "Agent".
Creating a token or approving an app takes an `agent` (`{ id }` or `{ name }`), offered when
the token list or consent answer includes `agents`; an older client sends none and gets the
agent named as the token. A paused agent's tokens are refused with a 403 that says so, and
keep their place for when it resumes.

**An agent's access narrows its tokens (THR-215).** Each agent has an access tier and a
project scope, read with the credential on every request (`AgentGrant` in
`lib/mcpCredential.ts`), so a change in Settings applies from the next request. `mcp/grant.ts`
maps each tool to the tier it needs: reads of the board need none, comments and reactions `read_comment`,
task writes (including relations, GitHub links and release bindings) `contributor`, and
project, status, tag and instruction writes `full`, as do an agent's name and look and
reading or changing webhooks (THR-332). A tool refused for its tier answers with an error that
names the agent, its tier and the tier needed; one refused because the agent is limited to
some projects (below) says it needs every project. Both say only people can change access, in
Settings. Every tool stays listed, so a client learns why rather than that a tool is unknown. An agent limited
to some projects is narrowed by the same lookups that enforce the workspace (`inScope` and
`reaches` beside `memberWorkspaces` in `mcp/read.ts`, `structure.ts` and `listChanges.ts`):
other projects' rows are missing, and writes to them are refused as not found among its
projects, without saying whether they exist. Tasks never change project, so a task in reach
keeps its statuses, tags, parent and subtasks in reach. A relation is listed, added and
removed only with both ends in reach, while `blocked` still counts every open blocker.
`create_project` and `move_project` act on the whole rail and need every project. Agents from
before tiers keep `full` access to every project, so nothing changed for existing clients. No
tool changes an agent's access, and `initialize` states it after the agent's
identity when it is narrower than full access everywhere.

**A token can be shared by several agents (THR-237).** A harness that runs several roles
(an orchestrator, a reviewer) through one MCP connection would otherwise need a token per role
and a client entry per token. Each token or OAuth app has an agent scope
(`mcp_tokens.agent_scope`): `pinned` (the default, and every token before THR-237) acts as its
one agent (`agent_id`) as above; `selected` acts as any agent of an allowlist
(`mcp_token_agents`); `all` as any of its owner's agents in its workspace, now and later.
A shared token's `agent_id` is its optional default agent. On a shared token's connection
every tool takes `asAgent` (the agent's name, in any case, or id), resolved on each call among
the token's agents (always its owner's, in its workspace) or falling back on the default. A call
with no agent, one it cannot act as, or a paused one answers a tool error that names the
agents it can act as and points at `list_agents`, a read-only tool only shared tokens list,
which returns the default and each agent's subtitle, pause, access, projects and role
instructions. Each call then runs as the resolved agent exactly as a pinned token's would:
its tier and projects (`toolRefusal`, `inScope`), attribution (`viaAgentId`, with the token's
name), `mentionsYou` and `byYou` on comments, `list_changes({ mentionedOnly })` and the
self-suppression of mention webhooks. `list_changes` leaves out only the writes the token made
as that agent (comment and structure history record `via_agent_id` too, backfilled from the
comment or token), so agents sharing a token follow each other, and a page cursor carries
the agent it was read as. A pause refuses only that agent's calls; the connection stays, unlike
a pinned token's 403. `initialize` keeps the orientation and workspace layers and replaces the
agent's layers with a short roster (name, subtitle, tier and projects, paused, default) and how
to use `asAgent`; each agent's role instructions come from `list_agents`. A pinned token's tools,
instructions and 403 are unchanged. Reactions follow the agent too: a reactor is the person
through the token as one agent (`comment_reactions.via_agent_id`, in its uniqueness), so each
agent adds, removes and sees `byYou` on its own, and `get_task` names each reactor's `agent`.
The synced reactions shape carries the column (THR-238), so the app names and marks each
reactor by its agent, and by its token's name only before it knows the agent.
Operation ids stay the credential's: a client never reuses one across agents, and keeping them
leaves a pinned token's replay identity as it was.

Creation (`POST /api/mcp-tokens`), approval and `PATCH` (`/api/mcp-tokens/:id` for a static
token, `/api/mcp-oauth/grants/:id` for an app) take `agentScope`, `allowedAgentIds` (with
`selected` only) and `agent`: required for `pinned` (or the token's own name, as before), and
for a shared token an optional default, null for none, which a `selected` token names among its
agents by id. Every agent must be the owner's in the token's workspace, or the request is
refused with a 422 and changes nothing; a refused approval leaves the consent request to retry.
A `PATCH` that changes agents states the whole grant. Lists answer `agentGrants` beside the
tokens and apps (`tokenId`, `agentScope`, nullable `agentId`, `allowedAgentIds`), since older
apps read each token strictly; the `multiAgentTokens` capability says a server takes them.
Settings → Agents lists shared ones under each agent they reach as `sharedConnections`, apart
from its pinned `connections`, and moves only pinned ones. Deleting an agent is still refused
while tokens are pinned to it (`deleteAgent` deletes any a caller left, as the check requires),
and leaves shared ones without it:
`agent_id` is set null and its allowlist rows cascade, while a check keeps a pinned token's agent.
A merge repoints pinned tokens, defaults and allowlists (without duplicates).

Better Auth's API-key plugin has hashed keys and rate limiting, and can verify keys with
session creation disabled. Throw needs one mandatory workspace scope and a credential
lifecycle owned by Settings and the backup code. A dedicated table and verifier keep
those rules and the key-management surface together. Better Auth continues to handle app
sessions with `bearer({ requireSignature: true })`. App sessions and cookies do not
authenticate to `/api/mcp`, and MCP tokens cannot open an app session or authorize REST,
shapes or token management.

## OAuth clients and workspace consent

The server advertises its canonical `BETTER_AUTH_URL` origin as issuer. Both
`/.well-known/oauth-protected-resource` and its `/api/mcp` suffix serve RFC 9728 metadata.
An unauthenticated MCP request challenges with the path-specific metadata URL. RFC 8414
metadata at `/.well-known/oauth-authorization-server` advertises the public-client
authorization code flow and refresh. These public routes allow cross-origin discovery and
preflight after checking Host. The signed-in management routes use the app's protocol and
session middleware. The compatibility response advertises their availability with `mcpOauth: true`.

A client presents its HTTPS Client ID Metadata Document URL. Throw verifies its self-ID,
name and registered redirect URI (native loopback IP callbacks may vary the port), resolves every DNS answer under the webhook public-address
policy and pins the connection to those answers. Operator webhook exceptions do not apply.
DNS resolution and the HTTPS request share a five-second deadline. Redirects are refused,
responses are size-limited and the cache holds at most 256 documents.
Throw selects `none` when the CIMD document lists it among the client's supported methods,
including when the legacy preference names another method. A client requiring signed
assertions must use a provider that implements them. Clients without CIMD register public redirect URIs at `POST /api/oauth/register`. Registration
is rate-limited and serialized against a 4,096-client cap. Registrations expire after 90 days.
Additional requested grant types are ignored. Registration does not verify ownership of a
client name. The consent page says so and shows the callback host.

1. `GET /api/oauth/authorize` validates the registered redirect URI, S256 challenge and
   exact RFC 8707 resource (the canonical absolute URL of `/api/mcp`). It redirects to
   `/oauth/consent?requestId=…` with a ten-minute, browser-bound request.
2. With the app session, `GET /api/mcp-oauth/requests/:id` returns the client name and CIMD
   domain (null for DCR), redirect host, scope, available workspaces and the person's agents in them. POST to its
   `/approve` child with `{workspaceId, name}` and, where the answer listed `agents`, an
   optional `agent` (`{id}` or `{name}`) the app acts as, or POST to `/deny`. Either decision consumes
   the request. Navigate to the returned `callbackUrl` to deliver the code or denial and
   the client's state. The page replaces itself with that address by script, not
   a form submission, which `form-action 'self'` would restrict. It follows only HTTPS and
   loopback callbacks.
3. `POST /api/oauth/token` takes a form-encoded code, client ID, original redirect URI,
   verifier and resource. Codes expire after two minutes. Access tokens last up to 15
   minutes. Refresh requires the client ID and resource and rotates the refresh token
   under a grant-row lock. Reuse revokes the entire family. The family expires 30 days
   after exchange. Only secret digests are stored. A minute timer reclaims up to 1,024 expired
   tickets across grants, including grants that no longer receive traffic.
4. Signed-in owners list connected apps at `GET /api/mcp-oauth/grants` and revoke them
   with `DELETE /api/mcp-oauth/grants/:id`, including after membership ends. Each grant has
   `lastChangeAt`, its newest attributed write (reads are not recorded), and `expiresAt`, null
   once its tickets have run out and the client must connect again.

`/oauth/consent` (`components/OauthConsent`) stands outside the app shell, since deciding needs
an account and none of its synced data. Signed out, it goes through `/login` and back with
`requestId` intact. Any account may return to it, even after another's session expired here.
It names the account deciding and switches to others on the device (ADR 0016) by a full load.
A request without the page's own token is never sent: an older server would answer for the session
cookie's account, which may be another (ADR 0016). With several workspaces none is chosen beforehand.
`/settings/mcp` lists Connected apps (`components/ConnectedApps`) above the static tokens, and
omits the section on a server without OAuth.

A Throw-owned grant shares the static credential's parent table, workspace membership
check, structure-operation foreign key and stable actor ID. Its display name supplies
`viaTokenName`. Rotating tokens preserves replay and the `list_changes` own-write filter.
Deleting the grant cascades to its tickets and replay rows. Backups exclude and restores
clear grants, pending requests, registered clients and every code, access and refresh ticket.

Better Auth's MCP and CIMD plugins provide general OAuth onboarding. Using them would
still require mapping their provider credentials and consent records to Throw's one-workspace
actor, replay lifetime and backup exclusions. Throw keeps this flow with its MCP actor
and uses Better Auth for the resource owner's login. Opaque credentials need no signing
key or JWKS endpoint. [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization),
[Better Auth MCP provider](https://better-auth.com/docs/plugins/mcp).

## Transport and compatibility

Mount Streamable HTTP at `/api/mcp` on the existing Hono server, using the official
TypeScript SDK `@modelcontextprotocol/sdk` pinned to `1.32.2`. Use the Web-standard
transport with a fresh server and transport per request and JSON replies to POST. The
tool catalog is fixed and calls are short and independent, so there is no MCP session ID,
server push or stream resumption. Authenticated GET and DELETE return 405. Electric
delivers task and board structure changes to Throw devices as it does for writes made in the app.
[Streamable HTTP specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[TypeScript SDK release](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/1.32.2).

Mount this route outside the app session middleware and [ADR 0003](0003-api-compatibility.md)'s
`X-Throw-Protocol` gate, under the existing server restore guard. The SDK handles MCP
version negotiation. Token management uses the signed app session and the Throw protocol
gate. Both surfaces use shared Zod input and output schemas. Throw's protocol stays at 1
before the first release. Existing app clients can ignore the new attribution columns and
tag positions. New app clients tolerate absent tag positions and attribution on older
servers and hide token management when the server lacks its API. Queued app writes keep their existing format.

## Tools

Tool descriptions tell the agent what the tool changes, which identifiers to supply and
how to handle refusals. Responses use structured data with bounded pages and continuation
cursors for lists and task detail sections. Reads return task UUIDs and current human-readable
keys such as `THR-12`. Tools accept either for a task reference, resolved only in the
token's workspace. Use the UUID for stored links and repeat lookups that must survive
project key changes. Key resolution follows [ADR 0007](0007-task-identifiers.md).

| Tool | Purpose |
| --- | --- |
| `list_changes` | Follow task, comment and board structure history in the token’s workspace. |
| `list_workspaces` | Identify the token's workspace and read its workflow instructions. |
| `list_agents` | On shared connections, read the roster, default, limits and role instructions. |
| `update_workspace_instructions` | Edit the workspace workflow with Full access to every project. |
| `update_agent_instructions` | Edit the acting agent’s role instructions or those of another agent on the same shared connection, subject to the rules below. |
| `update_agent` | Edit the acting agent’s name, role line, color or icon, or those of another agent on the same shared connection, under the same rules. |
| `list_webhooks` | List the owner’s webhooks the agent reaches: what each follows, whom it wakes and how its last delivery went. Full access. |
| `update_webhook` | Edit a webhook’s name, filters and quiet window, or turn it on or off. Full access. |
| `list_projects` | Find projects, their current keys, appearance, priority names, rail positions and workflow instructions. |
| `list_statuses` | List a project's statuses, categories, positions and defaults. |
| `list_tags` | List a project's tags with IDs, parents, appearance, sibling positions and paths. |
| `create_project` | Create a project in the token's workspace with starter statuses and an optional proposed key, appearance and workflow instructions. |
| `update_project` | Edit name, key, appearance, priority names or workflow instructions. |
| `move_project` | Place a project before or after a neighbor in the workspace rail. |
| `create_status` | Add a status to a fixed category in a project. |
| `update_status` | Rename a status or make it its category's default. |
| `move_status` | Place a status before or after a neighbor in the same project and category. |
| `create_tag` | Create a root or nested tag. Roots may have a color and icon. |
| `update_tag` | Rename a tag, edit its appearance or change its parent. |
| `move_tag` | Place a tag before or after a sibling under the same parent. |
| `list_tasks` | List tasks or search their titles, descriptions and current keys. Filter by project, status or category, priority, size, tag, parent and trash state. Exclude effectively trashed tasks by default. |
| `get_task` | Read a task, its relations and whether an open task blocks it, and its subtasks, attachments, comments (with their reactions grouped by emoji, what each replies to and whom it @mentions) and history, with cursors for those sections. |
| `get_attachment` | Read a file on a task or comment: a link to the original, and an image or frames of a video to look at ([below](#attachments)). |
| `create_task` | Create a task in a project or create a subtask by supplying its parent. A `notice` says when that parent is already closed. |
| `update_task` | Edit the title, description, priority or size, change the parent (`parentId`, a task key or id, or `null` for top-level; THR-288), or trash or restore the task. A parent change follows the app's rules and refuses with the reason; a `notice` says when the new parent is closed. |
| `move_task` | Change status or place a task relative to an existing neighbor in the destination lane. The server computes the position with the existing fractional ordering. It never changes the parent. |
| `add_comment` | Post a comment on a task, optionally as a reply (`replyToId`) to another comment on the same task. |
| `add_comment_reaction` | React to a comment with one emoji, as the calling token. Answers `existing` if the token already has. |
| `remove_comment_reaction` | Take the calling token's emoji off a comment. Answers `absent` if it was not there. |
| `set_task_tags` | Set or clear the primary tag and add or remove individual secondary tags. |
| `add_task_relation` | Link a task to another in the workspace: `blocks`, `blocked_by`, `duplicates`, `duplicated_by` or `relates_to`. |
| `remove_task_relation` | Remove a relation by id, or by the task, relation and other task. |
| `link_github` | Attach a GitHub issue or PR by task and URL. A token connection can [read the PR once](0017-github-integration.md#pull-request-snapshots-on-attachment-thr-298) per call. |
| `unlink_github` | Remove a link by task and link ID from `get_task.githubLinks`. |

Task reads include nullable `size`. The fixed values 1–5 mean XS, S, M, L and XL.
Omit size on create to leave it unset. Updates supply `{ before, after }` and use null
to clear it. `list_tasks` accepts a size to match, null for unsized tasks, or omission
to include all sizes. Size changes and refusals use the same task history and change feed.

Users can configure projects, statuses and tags in Throw or through MCP. Structure writes
cover active projects and their statuses and tags. Trashing, restoring or deleting board
structure is outside the tool surface, as is permanent removal.

Task relations (added 2026-11-22) take task UUIDs or keys and a role as the named task sees
it, which the server stores as one row: `blocked_by` is the other task blocking. Adding
derives the relation id from the operation ID, so a retry answers as the first call did,
and a link that already exists under another id answers `outcome: "existing"`. The reverse
of a directed relation is refused with a message that says to remove it first. Removing is
idempotent and answers `outcome: "absent"` once the relation is gone. Both write the
relation items described in the data model to both tasks' history, which
`list_changes` returns with `relationId` and `relation`, and queue `task.updated` webhooks.
`get_task` lists each relation with the other task's key, title, category and trash state,
and `blocked` says whether an open blocker remains. Relations are informational and never
stop a move. Primary and secondary are task assignment roles. A tag may
hold either or both roles.

## Attachments

Added 2026-12-25 (THR-287). Throw should never be why a model lacks information it could use, so
an agent gets every attached file as it was sent ([ADR 0025](0025-attachments.md)). `get_task`
pages through a task's files and its comments', with what each is and the `commentId` it is on.
`get_attachment` reads one. Like other reads it needs no tier, and a file outside the agent's
projects is not found.

- **The original, by link.** `download.url` opens the one file for an hour and takes range requests.
  It holds a signed ticket with ids and no credential. Tool answers cannot carry a recording,
  and a shell can work on a file better than on an answer. The ticket names the token and agent it
  was given to, which every request looks up again (`currentActor` in `lib/mcpCredential.ts`), so a
  pause, a narrower scope or a revoked token ends an agent's links at once.
- **An image, inline.** Scaled to fit 1568 px, as WebP on white, for at most 512 KiB.
- **A video's frames, inline.** Six, evenly spaced, each within 1024 px and 80 KiB and after a line
  that says when it is. Each is what the screen showed then: a recording of a still screen goes
  without new frames, so the line also says since when nothing changed. They are a glance, and the only view for a client without a shell, which
  can ask for up to six moments of its own with `at`. An agent with a shell is told to pull its own.
- **Why these sizes.** Some clients refuse an answer over 1 MB, and base64 adds a third. The
  data is in `structuredContent` and as text, as for every tool, and pictures follow the text.
- **A picture is extra.** When there is none, or fewer frames than asked for, the answer still has
  the link, and a `notice` says why. One view is made at a time, in one of the two places media is
  processed in, so uploads keep the other. It waits for ten seconds at most, and frames get twenty.

A file in the trash reads as its task does, which `effectivelyTrashed` marks. A removed file is not
found, and one that is listed but missing from the server's disk answers with an error that says so.
Agents cannot attach files yet, and text files and documents come by link only.

## Workflow instructions

Added 2026-11-28. A workspace and each of its projects can hold workflow instructions: up to
8,000 characters of Markdown or plain text on how their people run the board. A fresh chat in
any client then starts with them, in place of a prompt kept in each app.

**Two layers.** A project's instructions add to its workspace's and never replace them, so
Throw stores and returns each on its own and leaves them for the agent to read together.
Project settings say so beside the field.

**Delivered twice.** The reply to `initialize` carries a short orientation to Throw, followed
by the workspace's instructions when it has some. They are read only for that message. Clients
may ignore it, so `list_workspaces` returns the workspace's instructions and `list_projects`
each project's, null when unset. Those are the calls an agent makes first, so reading them
costs no extra one. Project instructions stay out of `initialize`, which would otherwise grow
with every project.

**The agent's role last.** Since THR-201 `initialize` layers built-in orientation, then the
workspace's instructions, then who the connection acts as (its agent's name and role), then
its access tier and projects when they are narrower than full access everywhere (THR-215), and
the agent's role instructions when it has some. A token shared by several agents (THR-237)
gets a roster in place of the agent's layers and reads their role instructions with `list_agents`.

**Editing instructions (THR-281).** People can edit each layer in Settings. Over MCP, edits
require `full` access. Existing Full agents gain these tools when the server is upgraded.
The app shows this permission in Settings and OAuth consent behind `mcpInstructionWrites`.
Older servers can support editing instructions in Settings (`workflowInstructions`) alone.

- `create_project` accepts optional `instructions`. On an active project the agent reaches,
  `update_project` accepts `changes.instructions: { before, after }` alongside other fields.
  A conflict in any field refuses the entire edit. Project writes return `current.instructions`
  as in `list_projects`. A replay recorded before THR-281 has no instruction snapshot.
- `update_workspace_instructions({ operationId, before, after })` requires access to every
  project, since the instructions apply to the whole workspace.
- `update_agent_instructions({ operationId, agent?, before, after })` defaults to the agent
  making the call. Even a project-limited Full agent can edit its own role instructions.
  A pinned token can target only its own agent. On a shared token, `asAgent` chooses who
  acts and `agent` names the target by name or UUID from the same `list_agents` roster.
  Editing another role requires the actor to reach every project. The target can have a
  lower tier. It must belong to the token's owner in the same workspace and, for a
  `selected` token, be on its allowlist. The tool changes only the text. Identity, pause,
  tier, project access and token grants remain under the owner's control in Settings.

Each edit compares the last-read text under lock and returns the structure result below.
Use null for unset instructions. Text is trimmed, limited to 8,000 characters and cleared
by null or blank text. A stale edit returns `conflicts: ["instructions"]` and the current
text. Permissions are checked before replay. Role edits bind the request to both resolved
agent IDs so a retry cannot silently change who acted or whose text it changed.

Instruction edits leave the structure log, change feed and webhooks alone. A project
creation or a combined edit reports only its other fields. Clients can reread the text
with the list tools or reconnect for a pinned agent's current role.

## Webhook and agent settings

Added 2026-12-25 (THR-332). Agents tune what wakes them and look after how they appear, so a
person need not repeat the same edit by hand in each webhook. Only settings that cannot widen
anyone's access or send the board's activity somewhere new are open. All three tools need `full`
access, and existing Full agents gain them when the server is upgraded, which it advertises as
`mcpSettingWrites` for the app's permission texts.

| Agents can change | Only people can, in Settings |
| --- | --- |
| A webhook's name, kinds of change, statuses, whose changes it ignores, quiet window, on or off | Its address, signing secret, test sends, project, agent and trigger; creating or deleting one; quiet mode |
| An agent's name, role line, color and icon, and its role instructions (above) | Its access tier, projects, pause, tokens and which agents a token acts as; creating, merging or deleting one |

- **Reach.** An agent finds only its owner's webhooks in its workspace, and only those that
  follow nothing outside its projects or that wake it. Its own may follow its mentions anywhere
  (no project, or `project_and_mentions` with a project it reaches), as a linked webhook sends
  nothing from a project its agent does not reach. One for the whole workspace, or for another
  agent's mentions beyond one project, needs every project. Any other answers as not found, as
  one that does not exist would, and `list_webhooks` leaves it out. Reach is checked before a
  retry can return its saved answer, and again against the project and agent that answer names.
- **Addresses.** A webhook's URL can hold a secret, so tools return only its host name. A
  delivery error passes only when it is one of Throw's own sentences (`publicDeliveryError`),
  as Node's can quote the address. The signing secret is never read.
- **Same effect as Settings.** `update_webhook` and `PATCH /api/webhooks/:id` share
  `updateWebhook` (`webhooks/update.ts`), so the rules for combining filters and what happens
  to waiting deliveries ([ADR 0015](0015-webhooks.md#filters)) are one piece of code.
- **Loops.** With `ignoreTokenWrites` off, a webhook sends agents' changes too. One linked to an
  agent never sends that agent's own, but one linked to none can wake an agent with its own
  writes. The tool says so, and a change that turns this on answers with a `notice`.
- **Whose look.** `update_agent` picks its target as `update_agent_instructions` does. A name
  that another agent or person in the workspace has, in any case, is refused with nothing
  changed: typed mentions link a name only when one participant has it. Settings refuses only
  the owner's own agents of that exact name, as before. A rename changes what `asAgent` takes
  from the next call, and `agent` must then be an id, so that a retry still finds its target.
- **Seen and undone in Settings.** An agent can silence its own wakeups, so each change is kept in
  `agent_changes` with who made it and the old values, in the write's transaction. The latest
  five of each webhook and agent stay, returned as `agentChanges` beside them. Settings shows the
  last one under the webhook or on the agent's card, opens the rest, and offers **Undo** while
  every setting in a change is still as the agent left it. An undo is an ordinary edit in
  Settings that also names the change (`undoes`), so the server refuses it with 409 when
  something changed again since the page loaded. Edits people make are not recorded. Like webhooks, the table is server-only, left out
  of backups and cleared by a restore. Role instruction edits are not in it.

Edits compare `before` values, conflict whole and replay as other structure writes do. They leave
the structure log, change feed and webhooks alone.

## Shared writes and conflicts

Extract the existing task create, task update and comment create bodies into shared server
functions. REST handlers validate app input and map the function result to the existing HTTP
response. MCP handlers validate tool arguments, translate them to the same write inputs and
call those functions directly. The functions keep the existing transactions, locks, task
number allocation, parent/status/tag validation, membership checks and activity writes. The
authenticated actor supplies `userId` and, for a token, its workspace constraint and name.
The workspace restriction belongs in the shared write queries as well as MCP reference lookups.

Under [ADR 0005](0005-offline-conflicts.md), an agent provides the before values it read for
the fields it wants to change. For descriptions it provides the returned description
version token. A move carries the observed task scope and uses a neighbor in the target
scope, checked when calculating the position in the write transaction. Position still
applies only in its computed status, priority and parent. Tag updates keep the primary's
before value and the existing independent secondary operations. Trash and restore compare
the task's own trash state. The result identifies applied and refused fields, including
placement failures, so the agent can read again before retrying a stale change. Creates
report any status or tag fallback the shared logic applied.

Use UUIDv7 for creates, comment IDs, change IDs and description versions. The adapter
can generate IDs, and a caller can supply a stable operation UUIDv7 to make retries of
the same write reuse the existing replay identity. Operation IDs are scoped to the
credential. A JSON-RPC request ID is independent of write replay. The committed rows go to Electric through the usual shapes. MCP clients get
the resulting task or comment reference and the write outcome. REST clients keep the
transaction responses their outbox uses for handover.

Project, status and tag tools use the same server write functions as the app. An MCP
structure edit compares every supplied before value under the relevant lock. If any value
is stale, the entire edit is refused and the reply gives the current row and conflicting
fields. To change the category default, the before value is the current default's UUID
and the after value is the target status's UUID. Changing a default keeps exactly one
default in that category. Moves take the last-read position (and parent for tags) and a
neighbor UUID. The server computes the fractional position in the same transaction.

Tags with manual positions sort first in each sibling group. Tags without a position
keep their alphabetical order, and moving a tag to a new parent clears its old position.
A move may assign positions to other siblings to preserve exact placement when positions
are missing or collide. The synced tag position is nullable and the tags collection
bumps its schema version. Older servers may omit the field.

Each structure write requires a UUIDv7 operation ID. Successful and stale outcomes are
stored atomically with the write and returned on an exact retry, even if the row has
changed since. Reusing an ID for a different structure request is refused. Replay records
are scoped to the credential, deleted with its revocation and excluded from backups.

## Text content

Accept and return Markdown for descriptions and comments. A lightweight server-side
Markdown parser and serializer map to Throw's text-only BlockNote JSON. Use an AST to
preserve paragraphs, headings, nested ordered and unordered lists, links, fenced and
inline code, quotes, dividers, and emphasis. Raw HTML, images and embeds are rejected on input. Permit
HTTP(S) and mailto link destinations. Reads never fetch a link. For existing content
outside the supported subset, return readable Markdown and identify any formatting or
blocks the conversion cannot represent faithfully. Include that indication with the
description version so a caller can avoid a lossy read-edit-write. A supplied description
replaces the document, and omission preserves it. The server carries no BlockNote editor
or DOM runtime.

## Attribution

Add nullable `viaTokenName` columns to `task_activity` and `comments`. A shared write
stamps the authenticated user's ID as before and snapshots the display name server-side
in the same transaction. The name remains readable after revocation, and neither table
stores token secrets or hashes. Refused task changes use the same attribution. For a
successful agent reorder that changes only position, write a visible history item
described as “Reordered”. Device-only reorders retain their existing replay-only entry.
A comment appears in Comments, with the token name on the comment itself.

Add attribution to the existing shape allowlists and bump both collections' `schemaVersion`.
History marks an agent's change with an icon that names the token (`TaskDetails/TaskHistory.tsx`),
and agent comments show “via <token name>”. Since THR-201 both also record the agent the token
acted as (`viaAgentId`): comments and history name and tint it, with the token beside it, and
`get_task` returns `agent` on comments, replies and history and `byYou` on comments, so a
moved token's old work stays with its agent and a merge carries it over.
Historical and ordinary app rows can have no attribution. The two existing tabs and the
offline timeline continue to use the same activity and comment shapes.

Project, status and tag mutations append to the server-only `structure_activity` log in
the same transaction as the write. The entries describe changed fields and carry the
actor, the credential's display name and ID, and the project key at the time of the write.
Creating a project also records its starter statuses. Default switches record each changed
status, and ordering changes record each affected position. Deleting a tag records its
subtree and the tag removals in task history. Deleting a status still requires that no task
uses it, so there is no implicit task reassignment. A project purge is represented by a
single project deletion that covers all its remaining children. Structure entries survive
project purges and are retained for the lifetime of their workspace.

### Replies and mentions

Added with THR-196 (2026-12-05), as a start on agents and people addressing each other in
comments. A comment can reply to another on the same task (`replyToId`, see
`docs/data-model.md`); `add_comment` checks it and refuses one that is not on the task, and
`get_task` returns `replyToId` with a `replyTo` quote (author, token and a one-line excerpt)
so an agent reads a reply without paging back for its comment.

A mention keeps who it names, a member (`person`, by user id) or an agent (`agent`, by the
id of the agent its tokens share; see `docs/data-model.md`, "Agent"). Markdown reads it as
`@` and the participant's current name. An agent mentions by typing `@Name` in
`add_comment`; the server links the name to the one participant who has it, and leaves a
name it cannot place as text. `get_task` lists each comment's `mentions` (`kind`, `id`,
`name`), and `mentionsYou` is true when one names the agent behind the calling token, so an
agent can pick out what was asked of it, across reconnects under the same name.

## Change feed

Start a session with `list_changes({})`, save its cursor, then read the board with
`list_tasks` or `get_task`. A write between those reads can already be on the board and
also appear on the next call. Handle overlap when applying the feed. Poll with
`list_changes({ since: cursor })`. With no saved cursor, `since: { after: "<ISO time>" }`
gives an approximate catch-up by server arrival time and then returns a snapshot cursor.
All pages use transaction order and a stable ID tie-breaker. Metadata on task and comment
changes uses the current task title and key. The field changes carry historical values.
For refused task fields, `after` is the value that stood and `requested` is the refused
value. Description changes carry versions. Set `includeOwn: true` to see the calling
token's writes. Comment reactions are acknowledgements rather than changes and are not in
the feed; `get_task` lists them, with `byYou` marking the calling token's own. A comment
created or edited carries `comment: { replyToId, mentions, mentionsYou, repliesToYou }`: the
comment it replies to while that still exists, whom it @mentions, with their names now, and
whether someone other than the calling agent wrote it in reply to that agent's comment
(THR-251; `get_task` marks comments the same way). `mentionedOnly: true` (THR-216) reads only
the comments created or edited so that they @mention the calling token's agent, those with
`mentionsYou`, and the comments others created in reply to its comments, within its
projects: what an agent woken by a mention webhook
([ADR 0015](0015-webhooks.md#mention-webhooks)) needs. A reply is read as it stands: once the
agent's comment, or the reply, is deleted, it no longer counts as a reply to the agent, as the
app then shows it as a plain comment. The agent's own replies to itself never count, even
with `includeOwn`.
It filters in the query, so each page is full of matches and every cursor, including the
final checkpoint, still moves past the changes it skipped; a later read with the same cursor
neither loops nor repeats them. An unfiltered read from the final checkpoint does not see the
skipped changes either; a page cursor is refused with the other setting (below).
Attribution uses IDs for filtering, so two credentials with the same name
remain distinct. Pre-migration entries only have names and remain visible by default.

Rows store the full writing transaction ID (`xid8`). An opaque `v1.` cursor holds the
previous Postgres snapshot, so a write still in flight at that snapshot can be read
after it commits. While paging, the cursor also holds the fixed upper snapshot for the
batch and the last transaction and event ID, with tie-breakers for backfilled or restored
rows and overlapping IDs from different sources. Pass each returned
cursor forward until `hasMore` is false, keeping `includeOwn` and `mentionedOnly` consistent
(a page cursor records both, and refuses the other setting as `cursor_invalid`). The batch's upper
snapshot then becomes the next checkpoint. Concurrent commits during paging are picked up
by the next batch. No per-reader state is stored on the server. A malformed, foreign
workspace, future or pre-restore cursor returns `cursor_invalid` with a fresh starting
cursor. Membership and token scope are checked on every call.

The feed uses the existing task log and a server-only journal of comment versions copied
from the comment write transaction. It records comment additions, edits and explicit
deletions and renders the before and after bodies in Markdown. Device drops record position deltas in the feed
without adding position lines to task history. Existing comments are
backfilled with the version present at migration. Task and comment history are kept for
the lifetime of their task. A task purge removes that history, including rows a reader
has yet to fetch. The journals add no shapes, collection versions or outbox formats.

Backups keep the journals. Restore re-stamps restored rows with the live restore
transaction, preserves their relative order and changes the feed generation, even when the
Postgres transaction counter has advanced. A newly issued credential can bootstrap and read the board again or use
time-based catch-up to read restored history.

## Security and operation

- Authenticate before decoding tool arguments. Return 401 for a missing, invalid or
  revoked credential. Cap request bodies at Throw's existing 1 MiB JSON limit, including
  chunked bodies, before parsing. Accept one MCP message per POST and bound page sizes
  and Markdown parsing work.
- Allow 240 requests per minute per connection-derived client IP before token lookup and
  120 per minute per token ID after authentication. Reuse Throw's trusted-proxy IP handling. Use bounded, expiring
  counters in the supported single-server deployment and return 429 with `Retry-After`.
  Client IP limits also cover failed authentication. Multiple instances would need shared
  limits or equivalent enforcement at the proxy.
- Give `/api/mcp` its own boundary before the application's CORS middleware. Version one
  serves clients outside the browser, without CORS or cookie credentials. Check the Host
  against the configured public authority and reject a present `Origin` other than the
  configured server origin with 403. Preserve `lib/securityHeaders.ts`'s API CSP and the
  app's existing CSP. Send `Cache-Control: no-store` and keep credentials and tool bodies
  out of logs.
- Follow the session-credential precedent in ADR 0011. Exclude token data from backups
  and clear the token table on restore, including when an imported archive contains it.
  A restore must not revive a revoked token. History and comments retain their attribution.

The [deployment guide](../deployment.md#connect-an-mcp-client) covers enabling access,
client setup, proxy controls and rotation after restore.
