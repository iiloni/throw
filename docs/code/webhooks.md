# Outbound webhooks: where the code is

A map of webhook deliveries, their filters and quiet mode. [The index](README.md) says how paths
are shortened.

Decision: ADR 0015, which has the rules behind all of it: events, quiet windows and folding,
quiet mode, mention and agent-linked webhooks, filters, delivery and the address policy.

## On the server

Webhooks are server-only. A write queues its deliveries in its own transaction and a worker sends
them.

| File in `webhooks/` | Does |
| --- | --- |
| `enqueue.ts` | Decides which webhooks a change concerns (`followsChange`, `agentReaches`), queues it, and drops what a retargeted or narrowed webhook no longer follows (`dropUnfollowed`, `dropUnreached`). `extendWaiting` pushes waiting deliveries back while a description is typed. |
| `update.ts` | `updateWebhook`, the one edit behind Settings' `PATCH` and MCP's `update_webhook`: checks filters against the target and brings forward or drops what waits. |
| `filters.ts` | Kinds of change, statuses and sources. `typesFor` removes `moved` when neither end of a move is chosen, and `viewOf` narrows an update by what is left, so an excluded move takes its position with it. |
| `fold.ts` | Folds a quiet window's changes to one task or project into their net effect. |
| `quietMode.ts`, `queued.ts` | Quiet mode, and the summary of what ending it sends. |
| `policy.ts`, `send.ts`, `signing.ts` | The address policy, the request and its signature. |
| `worker.ts` | Claims and sends deliveries. |

`newlyMentioned` in the server's `lib/commentWrites.ts` finds whom a comment newly mentions, for
webhooks that follow an agent. `mergeAgents` in `lib/agents.ts` repoints a merged agent's
webhooks.

## In the app

Settings manages webhooks at `/settings/webhooks` (`components/Webhooks`): `WebhookFilters.tsx`
has the filters, and `AgentWebhooks.tsx` lists and adds an agent's linked webhooks on its card in
Settings → Agents, sharing `WebhookSurfaces`. `WebhookChanges.tsx` shows under a webhook's row what
agents changed about it (`agents.md`, "Settings over MCP"). `lib/typingHeartbeat.ts` sends
`POST /api/tasks/:id/typing` while a description is a draft.

## Quiet mode in the app

The rail's Quiet mode button (in the account's menu on a short rail) and the phone switcher's Quiet mode toggle (`QuietModeRow`) show it
while a webhook is on or it is on (`lib/webhookQuietMode.ts`; offline only while on,
unchangeable); the phone title carries a mark.

While it is on, the desktop rail's toggle previews what ending it sends in place of its hint
(`AppShell/QuietModeHoverCard.tsx`, THR-253): `useQuietModeQueue` reads `GET
/api/webhooks/quiet-mode/queued` (`webhooks/queued.ts`) each time it opens online, pending
deliveries only, grouped by webhook and task or project setup, each task told by its key and its
folds' net changes as History lines (`changeLine`, `HistoryLineText`).

On a phone (THR-271) the button at the end of the switcher's toggle, while it is on, opens the
same summary as the switcher's `queued` view, listing all the server sent; both draw it from
`AppShell/QuietModeQueue.tsx`, which never counts deliveries (a task's folded changes and each
comment are separate deliveries, which says nothing useful to a reader).
