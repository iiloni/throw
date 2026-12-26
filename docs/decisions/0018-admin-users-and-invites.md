# 0018: Server user administration and invite links

Status: accepted

The first account becomes admin and can always be made. After it `REGISTRATION` is `closed`
(the default), where each account needs a seven-day, single-use admin invite, or `open`,
where anyone can make one. This is Catch's rule. Dev stacks run open. A supplied token must
be valid in open mode too. `invite` is accepted as an older name for `closed`: the example
Compose file passed it to servers deployed since 0.2.1-preview, and refusing it would stop
them from starting. No mode refuses a good invite. `closed` once did, but Compose files
from before invites pass it as their default, so admins there could make links that nobody
could use. A server set to `closed` now honors invites still outstanding; once they are
revoked or expire, nobody can join. Signup serializes the bootstrap decision, claims the
invite, creates the credential, session and personal workspace and records the new user
in one database transaction. A failed signup leaves the invite available.

Admins issue and revoke invites under `/api/admin/invites`. Creation returns a random
token once. The shared login-link format puts the token in the fragment. The signup
API accepts the token in `X-Throw-Invite`. The sign-in page reads the fragment and
forwards it at signup; the Android app, which the link does not open, takes the link pasted
into sign-up or into its server setup. The database stores its SHA-256 hash. A label is for the
admin's reference. At most 100 invites are usable at once. Deleting an invite revokes
the link and preserves the account it made. An admin who loses the role loses their
unused invites with it. Backups retain invite hashes, expiry times
and claim history. Restoring an archive can therefore reactivate a link revoked or used
after the backup if its original expiry is still in the future.

The server-wide user directory exposes id, name, email, role, creation and last login.
All admin requests check the actor's live role, including backup download tickets.
Role edits, password resets and deletion serialize and check the actor again under lock.
Admins cannot perform these three actions on themselves. A reset replaces the credential
hash and revokes every target session atomically. The temporary password is returned once
with caching disabled and remains valid until changed. A password change under way when a reset
lands is refused: it replaces only the password it verified, and its new session is removed.

Account deletion locks its workspaces and removes each one left without members.
Their projects, statuses, tasks, tags, relations, comments, history, webhooks, deliveries
and GitHub data cascade with them. Workspaces with other members retain their contents
and existing membership roles. In surviving workspaces comments, task activity,
structure and comment history and GitHub connections keep nullable author/creator
references. The account's credentials, sessions, memberships, MCP tokens (and replay
records), owned webhooks (and deliveries) and issued invites cascade. Other admins'
invites claimed by the deleted account stay used with a null recipient.

Admins manage both at Settings → Users (`/settings/admin/users`), listed under Admin with
Backups once the session says the account is an admin. A temporary password or invite link is
shown once, and holds back an update's reload while it is on screen.

These online REST endpoints are outside sync and the outbox. Protocol 1 advertises the
additive `adminUsers` capability on `/api/compatibility`. Clients can hide these controls
when it is absent. Older clients keep their existing signup flow on open servers and can
sign in to accounts already created. The backup download ticket route remains before
the protocol gate (ADR 0011).
