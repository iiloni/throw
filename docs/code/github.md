# GitHub: where the code is

A map of connections, deliveries, status rules, links, releases and the backfill. [The
index](README.md) says how paths are shortened.

Decision: ADR 0017, which has the rules behind all of it.

## Connections and their settings

GitHub repositories connect to a workspace, one connection per repository (ADR 0017, THR-233:
`github_connections`), and any number of its projects follow each one
(`project_github_connections`); a project's status rules are its own (`project_github_settings`),
shared by every repository it follows. `routes/github.ts` declares the workspace routes
(`/api/integrations/github/workspaces/:workspaceId/connections`) and the project's bindings, rules
and older single-repository routes, and `github/connections.ts` carries them out; the older routes
act on the repository the project followed first.

Settings → GitHub (`/w/:workspaceId/github`, `components/WorkspaceGithub`, THR-234) lists the
workspace's repositories with who follows each, connects one (for the projects chosen), edits,
turns off, rotates and deletes them. Project settings' GitHub page (`components/GithubConnection`)
lists the repositories the project follows, each a `RepositorySection` (`Repository.tsx`, shared
with the workspace page) with its own History sync, follows another of the workspace's in one tap
or connects a new one apart (`NewRepositoryForm`), and stops following. Both read
`lib/githubSettings.ts` (`useGithubConnection`, `useWorkspaceGithub`), which `SettingsHub`
provides; against a server older than THR-233 the project page falls back to the older routes and
one repository (`legacy`). Forms a `ManagementSurface` draws are handed their actions as props,
since a phone draws them in the shell's drawer, outside these contexts.

## Receiving deliveries

`apps/server/src/github` verifies GitHub's signed webhooks at
`/api/integrations/github/webhooks/<token>`, deduplicates them by `X-GitHub-Delivery` once per
connection and hands them to `githubHandlers` in `github/dispatch.ts` once per active project that
follows the repository, in project id order (`dispatchGithubEvent`).

## Status rules

The opt-in status rules (`github/statusRules.ts`) move linked tasks when a pull request or issue
changes state, in the delivery's transaction and as a board move would; the link and status change
share one history entry and one webhook (`recordGithubChange` in `github/linkData.ts`).

GitHub does not order deliveries, so a rule answers the first state-changing action a link gets,
not a change in its shown state: the link's server-only `ruleState` (`changesState`) lets an
`opened` that follows `labeled` fire and keeps a late `opened` from moving anything.

The app reads the rules from the project's view and saves them with `PATCH …/status-rules`
(`saveRules` in `lib/githubSettings.ts`), from the GitHub page's Status rules, shown once for all
its repositories (`GithubConnection/StatusRules.tsx`): a status menu on desktop and the drawer's
status grid (`StatusOptions`) on a phone.

## Releases

GitHub releases and task bindings sync as read-only collections (ADR 0017). Webhook binding lives
in `github/releaseEvents.ts`, with manual REST and MCP actions in `github/releases.ts`. The task
pane leads its GitHub links with release pills (`TaskReleases`), or Merged · unreleased while a
merged pull request waits for a shipped release; both boards filter by Unreleased or a release
through `BoardData.releases` (`boardReleases` in `lib/githubReleases.ts`, matching MCP's
`unreleased`), which the prototype leaves out to hide the Release filter.

Release pills, picker options and the boards' Release filter name a release's repository only
where one project's releases span several (`releaseRepoNames` in `lib/githubReleases.ts`).

## History backfill

`POST …/projects/:projectId/connections/:connectionId/backfill` (or `…/backfill` for the first
repository) imports one repository's GitHub history from before the connection into a project
(`github/backfill.ts`, ADR 0017), one run at a time per binding: links, releases and bindings,
without status rules, history entries or outbound webhooks. `github/api.ts` reads GitHub within
its limits and `github/releasePlan.ts` picks each task's earliest release. Each repository's
History row on the project's GitHub page (`GithubConnection/History.tsx`) runs it when the
connection says `canBackfill`.

## A task's links

A task's linked pull requests and issues show in its Links tab or side column
(`components/TaskGithubLinks`). Link to GitHub (`GithubLinkPicker.tsx` there) is its own picker,
apart from the relation picker: it opens on the followed repositories' recently updated pull
requests and issues above the releases, filters them as you type and adds GitHub's search
(THR-175: `GET …/projects/:projectId/items` in `github/items.ts`, which reads GitHub with each
connection's token, keeps answers a minute and reports what it could not read as `gaps`;
`useGithubItems` and `githubItemQuestion` in `lib/githubLinks.ts`).

The picker links a pasted address, `owner/repo#123`, `repo#123` or `#123` from any repository the
project follows and has on (`useGithubRepositories`, `pastedGithubItems`), showing the item GitHub
has for it, or, where GitHub cannot say (no token, no Issues: Read, its limit, an older server's
404), each kind in each repository, and binds the project's releases (`lib/releaseBindings.ts`),
online only.

The picker and MCP's `link_github` share `addGithubLink` in `github/manualLinks.ts` (THR-298).
With a token it reads just the attached PR or issue outside the transaction, rechecks the binding
under lock and uses `writeLink` without running status rules. A repeat can refresh the snapshot
quietly.
