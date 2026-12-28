# 0003: API compatibility

Status: accepted (2026-10-13)

## Context

A self-hosted server and its clients update at different times: an installed PWA or an
Android app can be older or newer than the server it reaches. A client that sends a write
in a format the server no longer understands, or reads rows of a shape it does not expect,
loses or corrupts data. Throw takes Catch's protocol gate.

## Decisions

**Clients state a protocol version and the server states a range.** Every data request
carries `X-Throw-Protocol`. The server answers 426 with its supported range when the
version is outside it. `GET /api/compatibility` returns the range without a header, so a
client can check before sending anything. Every Throw server has that route, so a 404 there comes from
a proxy whose server is away, or from something else. The device sends nothing, keeps what it knows of the
server and asks again; it does not ask for a server update.

**Bootstrap requests are never gated.** Health, compatibility, authenticated version/release discovery and auth routes work for any
client, so an incompatible one can still tell the user what to update.

**An incompatible client waits.** Its writes stay in the outbox and its shapes stay idle
until one side is updated. A protocol rejection is never treated as a permanent failure of
a write, and local data is never cleared to recover.

**The server marks its own answers.** Every `/api/*` answer carries `X-Throw-Protocol`, which CORS
exposes to the Android app. A device drops a queued change over a 4xx only when the answer has the
mark and an `error` in its JSON body. Anything else may come from a proxy, and is tried again
(ADR 0002). Servers up to v0.5.4 do not mark their answers. The device tells by the answer to its
last `/api/compatibility` check: if that came without the mark, the `error` alone decides, so an older
server, or one behind a proxy that takes the header off, can still refuse a change. Older apps ignore
the mark. Two answers have no `error` on purpose, since they say nothing about the change: a route
that the server does not have, which an update can add, and a body that was cut off on its way.
A 2xx to a write counts only when it names a `txid` or null, as every server's do: a sign-in page or
gateway that answers with JSON of its own has not saved the change.

**Only the server's own 401 ends the session.** Something in front of the server, such as a proxy or the
network's sign-in page, can answer 401 too. The device then behaves as when the server cannot be reached:
it keeps the session and its changes, says that it is offline and tries again (`observeSignedOut` in
`lib/compatibility.ts`).
- A 401 with the mark ends the session at once.
- So does any 401 when the last check came without the mark, as from a server up to v0.5.4. The device
  cannot tell whose it is, and one sign-in too many is better than going on with a session that has ended.
- A 401 without the mark from a server that has it is a proxy's, or the server's under a page that the
  proxy put in its place. So the device asks `/api/auth/get-session`, which answers 200 for an ended
  session too, with `null`, and a proxy that replaces errors lets that through. Only `null` ends the
  session. The compatibility check also runs before the next request, so a server that was put back to an
  older version is believed on the next try.

A request that is called off while the device asks this ends at once.

The proxy can let the compatibility check through and refuse the tables, or some of them. So the device
notes which it refuses (`refusedTables`), and the app stays offline until the server itself has answered for
each, not only for the check. The server holds a table's request for some 20 seconds while nothing changes.
A refused table is therefore asked for without `live`, which the server answers at once, and one that gets
through has the others try again. Only a change that is sent meanwhile ends "Offline" too soon, until a
table is refused again, some ten seconds later at most. Meanwhile the server gives no rows, so a page goes on waiting for a slow
device's own (ADR 0002).

Better Auth's client forgets the session's user over any 401, so one
without the mark is handed to it as a 503 (`lib/auth.ts`).

Android's hourly reminder refresh does not know whether the server marks its answers, so it asks about
every 401 without the mark. Older servers answer that question the same way.

**A server names the transaction of a change it had already.** A replayed write is answered as before,
with an `appliedTxid` beside its `txid`, and an `appliedSecondaryTagsTxid` where a task's tags changed
(ADR 0002). Older apps ignore those fields, and `txid` is null, or a number, wherever it was, so nothing
changes for them. An app that gets neither, as from a server up to v0.5.4, keeps nothing of the change
until it syncs, as before. The `places` in a queued write's metadata are new too: older apps pass over
them and send the same request, and a write without them, which an older app queued, is sent as it is.
No protocol bump is needed.

**The version changes only for incompatible contracts.** UI changes, compatible fixes and
additions with a fallback leave it alone.

**The deployed previews use protocol 1.** Preview clients can already be installed.
An incompatible change raises the client version
and the server's maximum, with tests at the boundaries and a documented upgrade order.

Some compatible additions advertise a capability in `/api/compatibility`. The task size
field uses `taskSize: true` so a new app can keep using an older server and send size
changes once the server supports them. Status colors use `statusColor: true`: older servers
can still sync uncolored statuses and accept ordinary status edits. The new client hides
the color picker while the capability is absent and keeps any queued color writes for retry.
Workflow instructions use `workflowInstructions: true` the same way: rows from an older server
have no `instructions`, the new client hides the field and keeps queued instruction writes, and
an older client ignores the column and leaves it alone when it edits other fields.
Servers that also let Full agents edit instructions over MCP advertise `mcpInstructionWrites`.
`mcpSettingWrites` says the same of webhooks' filters and agents' names and looks (THR-332).
`attachments` can be false on a server that has the feature: it says whether there is somewhere to
keep files now, so it can change without an upgrade ([ADR 0025](0025-attachments.md)).
`attachmentSync: true` says that it has the `attachments` shape. The first servers with the routes do
not, and the new client neither opens the shape nor sends files there: they wait on the device.
OAuth consent and Settings describe each permission only when the server advertises it.

## Consequences

- New data routes are gated by default; a new exemption is a decision to record here.
- Shared TypeScript types check one build against itself. A contract change still needs
  thinking through old client with new server, and new client with old server.

- Backup downloads are a data exception: plain browser links use an expiring
  signed ticket and a current server-admin check instead of protocol/auth headers (ADR 0011).
- Attached files are read through `GET /api/attachments/:id/content` with a signed ticket in the
  link instead of the headers, and a membership check on each request (ADR 0025).
- `/api/mcp` is an external protocol endpoint. The MCP transport handles MCP protocol
  versions, and requests use a separate credential. Its public OAuth and discovery endpoints
  also use their external protocol. Signed-in consent and grant management use the app gate. The app's token management routes
  follow the Throw data gate as usual. See [ADR 0014](0014-mcp-server.md).
