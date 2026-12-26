# Code maps

Where each feature's code is and how its parts fit together, for whoever changes it next. What
the product should do is in [the spec](../spec.md), fields and write rules are in
[the data model](../data-model.md) and the reasons are in [the decisions](../decisions).

| Map | Covers |
| --- | --- |
| [shell.md](shell.md) | The rail, phone switcher, drawer, pulls, page motion, settings, shortcuts, project icons and accounts |
| [boards.md](boards.md) | Both boards: lanes, rails, folds, filters, moves, selections, card marks, the compact board, and the dependency graph |
| [tasks.md](tasks.md) | The task pane and screen, parents, comments, mentions, references, relations and link previews |
| [activity.md](activity.md) | Activity notifications, Web Push, the Activity page and sidebar |
| [attachments.md](attachments.md) | Files on tasks and comments: storage, uploads, links, previews and cleanup |
| [sharing.md](sharing.md) | What other apps share into Throw: the Android plugin, the share target, the inbox and the capture window |
| [reminders.md](reminders.md) | Personal reminders on the server, the web and Android |
| [webhooks.md](webhooks.md) | Outbound webhooks and quiet mode |
| [github.md](github.md) | Repository connections, deliveries, status rules, links, releases and the backfill |
| [agents.md](agents.md) | Agents, shared tokens, access and MCP |
| [../tags.md](../tags.md) | Tags: data, actions and components |

Paths are shortened. `Board/state.ts` and other capitalized folders are in
`apps/web/src/components`; `components/…`, `routes/_app.tsx`, `sw.ts` and `styles.css` are in
`apps/web/src`. `lib/…` is there too, unless the text says the server's. `github/…`, `mcp/…`,
`notifications/…`, `push/…`, `reminders/…`, `webhooks/…` and the other `routes/…` are in
`apps/server/src`.

A change to a feature updates its map in the same pull request. Say what the code cannot: which
file to start in, and what depends on what. Leave out what the spec or a decision already says,
and put a rule for whoever edits the code in the matching [rules file](../rules).
