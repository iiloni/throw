# Deploying Throw

The owner chose an **operator-owned deployment directory**, with examples maintained in
Throw. Neither app depends on the other's repository or release cadence. Production needs
Docker Engine with Compose v2 (including `--wait`), a domain and an HTTPS reverse proxy.
The web app requires a secure context for offline storage and service workers. Postgres and
Electric are private to the Docker network; expose only the app through HTTP/2 HTTPS.

## Throw alone

1. Create a directory such as `~/services/throw`, outside any checkout. Copy
   `docker-compose.yml` as `compose.yaml`, `.env.example` as `.env`, and
   `scripts/backup.sh`/`scripts/update.sh` beside it. Copy files from the chosen release
   revision, reviewing infrastructure changes on later upgrades.
2. Set `THROW_IMAGE=ghcr.io/iiloni/throw:stable` (or an exact version/digest),
   `BETTER_AUTH_URL=https://tasks.example.com`, and separate `BETTER_AUTH_SECRET`,
   `POSTGRES_PASSWORD`, and `ELECTRIC_SECRET` values. Generate each with
   `openssl rand -hex 32`; `chmod 600 .env`. Set `THROW_BIND_ADDRESS=127.0.0.1` behind a
   proxy on the same host. Back up `.env` securely outside the server.
3. Keep the Postgres, Electric, backup and attachments volumes in the example. Published images require
   the package to be public; see [release setup](releases.md). Before the first publication,
   build a checkout with `docker-compose.build.yml` instead (development instructions).
4. Point DNS and the proxy at host port 3100 (container port 3000), preserving Host and
   forwarding HTTPS scheme. If the proxy forwards client IPs, configure `TRUSTED_PROXIES`
   with its actual IP/CIDR rather than trusting arbitrary clients. Do not expose Postgres
   or Electric ports. Start and verify:

   ```bash
   docker compose pull --ignore-buildable
   docker compose up -d --wait
   curl --fail https://tasks.example.com/api/health
   ```

5. Create the first account before opening access generally: it becomes the server admin.
   Registration is then closed (`REGISTRATION=closed`, the default): later accounts need a
   seven-day, single-use invite, which admins make in Settings → Users.
   `REGISTRATION=open` lets anyone make an account. `REGISTRATION=invite`, an older name for
   `closed`, still works. Catch and Throw accounts are independent.

   Earlier versions refused invites on a server set to `closed`; such a server now honors
   those still outstanding. To let nobody join, revoke them in Settings → Users or wait for
   them to expire, and make no new ones.
6. Make a backup, export it off the host and verify a restore in a disposable deployment
   before relying on it. Enable daily backups in Settings. Use `./update.sh` for updates.

Throw keeps an idle connection open for 3 minutes, longer than Caddy, Traefik and nginx do by default.
If your proxy keeps idle connections to Throw for longer, set that limit below 3 minutes (`keepalive` in
Caddy's `transport http`, `idleConnTimeout` in Traefik, `keepalive_timeout` in an nginx `upstream`), or
a request now and then gets a 502.

For a Docker-connected Traefik proxy, remove the server's host port mapping, add only the
app to the proxy's external network, and configure a unique router/service name:

```yaml
services:
  app:
    networks: [default, proxy]
    labels:
      - traefik.enable=true
      - traefik.docker.network=proxy
      - traefik.http.routers.throw.rule=Host(`tasks.example.com`)
      - traefik.http.routers.throw.tls=true
      - traefik.http.routers.throw.tls.certresolver=letsencrypt
      - traefik.http.services.throw.loadbalancer.server.port=3000
networks:
  default: {}
  proxy:
    name: proxy
    external: true
```

Adapt the resolver and network to the proxy already installed. HTTPS, DNS and certificates
are operator configuration, not managed by the release workflow.

## Attachments

Files people attach to tasks and comments ([ADR 0025](decisions/0025-attachments.md)) need a volume
at `/data/attachments`. The Compose examples have one.

### On a server set up before attachments

Updating the image needs no change: Throw starts and works as before, and refuses uploads until the
volume is there. It says so in its log at startup. To turn attachments on, add two lines to your
Compose file, under Throw's service and under the top-level `volumes`:

```yaml
services:
  throw: # `app` when Throw runs alone
    volumes:
      - throw_attachments:/data/attachments
volumes:
  throw_attachments:
```

Then run `docker compose up -d throw`. No setting in `.env` is needed. To use a directory instead,
make it writable by UID 1000 first (`chown 1000:1000`) and mount that.

Check it with `curl https://tasks.example.com/api/compatibility`, which answers
`"attachments":true`. If it is false, `docker compose logs throw` says why. A server running outside
a container needs only `ATTACHMENTS_DIR` set to a directory it can write to.

### Limits

| Setting | Default | |
| --- | --- | --- |
| `ATTACHMENT_MAX_MB` | `100` | The largest file, in MiB. At most 2047. |
| `ATTACHMENT_QUOTA_MB` | `10240` | What one workspace's files may add up to, in MiB. `0` for no limit. |
| `ATTACHMENT_TYPES` | `*/*` | Media types people may attach, comma separated: `image/*,application/pdf`. |
| `BACKUP_ATTACHMENTS` | `true` | Whether backups hold the files; see [backups](backups.md#attachments). |

In the combined example their names start with `THROW_`. In your own Compose file, pass them to the
container under `environment`. A lower limit leaves existing files alone.

Uploads stop when less than 512 MiB of the disk would be left. A removed file counts toward the disk,
though not the quota, for seven days.

The proxy must let a request body of `ATTACHMENT_MAX_MB` through, and an upload take minutes. nginx
allows 1 MB unless `client_max_body_size` is set, and Cloudflare 100 MB on its Free and Pro plans.
Keep the `access` parameter of `/api/attachments` links out of proxy logs, or treat those logs as
private: a link opens its file for an hour.

## Several Postgres hosts

`DATABASE_URL` can name more than one: `postgres://throw:password@db1,db2/throw`. Each has to listen on
port 5432, as the server does not start with a port after any host but the last. It uses the first, and
goes on to the next when that one cannot be reached or turns connections away, as while it starts, stops
or is full. It then stays on the next until that one fails in turn, also once the first is back. If one
of them is a read-only standby, add `?target_session_attrs=read-write`, or the server can stay on the
standby, where nothing can be saved.

## Stopping and restarting

`docker compose stop`, `restart` and an update let the server stop by itself, usually in well under a
second and with exit code 0. It takes no more connections, then:

- Requests under way get up to 2 seconds for their answer. An upload or download that takes longer is
  cut off. Devices send a change or a file without an answer again, and a change that was saved
  already is not made twice. An answer closes its connection, so that a proxy sends nothing more on it.
- An app's open request for changes is closed at once. The app asks again when the server is back.
- No reminder, webhook or scheduled backup begins any more: the next start does what came due. A reminder
  more than a day late no longer rings. Those being sent get all of the 8 seconds. After that a reminder's
  notification is lost, and a webhook is sent again about two minutes after it was first sent.
- Notifications of the last changes are still sent, and a backup or restore can finish, in what is left of the
  8 seconds. What becomes of a longer backup or restore is in
  [Updating and recovery](backups.md#updating-and-recovery).
- After 8 seconds it exits in any case, for example when Postgres does not answer.

Docker kills a container after 10 seconds, so leave `stop_grace_period` out or above that. A Compose
file with its own `command` for Throw has to start the server with `exec`, as the image does.

While the container still makes its update backup or migrates, and for up to a second after that, a
stop takes Docker's 10 seconds and ends in a kill (exit code 137). Each migration run is one transaction, so
the next start does it again.

## Connect an MCP client

On a build with [MCP support](decisions/0014-mcp-server.md), open **Settings → MCP access**.
A client that supports OAuth needs only the URL `https://tasks.example.com/api/mcp`. It opens
Throw in your browser to choose a workspace, name the connection and approve it. The
connection then appears there under **Connected apps**, where you can revoke it.

For any other client, create a named token for a workspace. The token lets the client act as your account
in that workspace. Use a separate token for each client so you can identify and revoke
its access independently. Copy the value when shown and store it in the client's secret
store. The client needs Streamable HTTP and support for a custom bearer token. Set the
URL to `https://tasks.example.com/api/mcp` and send `Authorization: Bearer <token>`.

The [MCP tools](decisions/0014-mcp-server.md#tools) can read and manage tasks and can
create, edit and reorder projects, statuses and tags in that workspace. Each structure
write takes a UUIDv7 operation ID. Reuse it to retry the same request. Existing tokens
gain the structure tools when the server is upgraded.

Agents read attached files through links to `/api/attachments` on the same address, which carry a
ticket instead of a token. A proxy that asks for its own sign-in there blocks them.

Write how you run your boards under **Settings → Workspace → AI workflow instructions**, and
what is particular to one project in that project's settings. Connected clients
[read both](decisions/0014-mcp-server.md#workflow-instructions). On upgrade, existing agents
with **Full** access can edit their own role instructions and instructions for projects they
reach. With access to every project, they can also edit workspace instructions and the role
instructions of other agents sharing their token. They can also tune the filters of webhooks
that wake them or stay within their projects and edit agents' names and looks, which Settings shows with an undo
([limits](decisions/0014-mcp-server.md#webhook-and-agent-settings)). Choose **Contributor** or
**Read & comment** in **Settings → Agents** for clients that should never do so.

Use the existing HTTPS proxy and preserve the configured Host and the Authorization
header. Disable caching on this path and keep credentials and request bodies out of proxy
logs. The endpoint has its own request limits. Forward client IPs only through the
configured trusted proxies. To disable access from outside the server for every account,
block `/api/mcp` at the proxy. To disable one credential, revoke it in Settings. After a
server restore, reconnect OAuth clients from the client and create fresh tokens for the
others you want to reconnect.

### Attach a pull request from a shared repository

In **Settings → GitHub**, connect the repository with a personal access token that can
read its pull requests: a fine-grained, read-only token for that one repository with
**Contents: Read** and **Pull requests: Read** (Metadata comes with them). **Issues: Read** is
optional: with it, the Link to GitHub picker also lists and finds the repository's issues and
a linked issue takes its real title and state. Without it the picker offers pull requests
alone, and an issue linked by its address or number keeps its default details. Keep the connection enabled and have the task's project follow it.
You can skip installing the webhook on GitHub and skip History sync. An agent with
Contributor or Full access to the project can then call
`link_github({ task: "APP-42", url: "https://github.com/acme/shared/pull/17" })`.
Keep the task key in Throw. The GitHub title and branch can use the team's usual wording.

Throw reads the PR once and returns its snapshot in `link`. Pasting the URL in the app
works the same way. Without a usable token or if the read fails, the link still works
with known or default details. Repeat the call to refresh it. Without a webhook, later
changes do not arrive automatically. The lookup does not fetch reviews or checks, move
tasks or make changes on GitHub. The agent never receives the repository token.

## Webhooks

[Webhooks](decisions/0015-webhooks.md) wake an external agent when a workspace changes.
Create one in **Settings → Webhooks** with a name, the receiver's URL, the workspace and
optionally one project. Copy the signing secret when it is shown. Each delivery is a small
signed JSON notice. The receiver checks `X-Throw-Signature` (`sha256=` and the hex
HMAC-SHA256 of the raw body, keyed with the secret), ignores repeated `X-Throw-Delivery`
IDs, then calls MCP `list_changes` with its saved cursor to read what changed. Deliveries
are retried for a few minutes and then dropped; `list_changes` still has the change.

By default Throw delivers only to `https://` URLs whose names resolve to public addresses.
It checks every address a name resolves to before each delivery, connects only to a
checked address and does not follow redirects. Loopback, link-local and cloud metadata
addresses are always refused. To reach a receiver on a private network, such as a tailnet,
trust it explicitly:

- `WEBHOOK_ALLOWED_HOSTS`: comma-separated host names or `*.` suffixes. A trusted name may
  resolve to private, CGNAT or ULA addresses, but never to loopback or link-local ones.
  For Tailscale HTTPS, use your tailnet's MagicDNS suffix, such as
  `*.example-tailnet.ts.net`.
- `WEBHOOK_ALLOWED_CIDRS`: comma-separated address ranges that are always allowed, such
  as Tailscale's `100.64.0.0/10,fd7a:115c:a1e0::/48`. Keep ranges as narrow as you can:
  an allowed range is reachable from any webhook on the server.

In the combined example, set `THROW_WEBHOOK_ALLOWED_HOSTS` and
`THROW_WEBHOOK_ALLOWED_CIDRS`. The Throw container must be able to reach the receiver,
for example by running Tailscale on the host. Receivers still need a valid certificate;
Tailscale HTTPS certificates work. `WEBHOOK_ALLOW_LOOPBACK_HTTP` exists for automated
tests and is refused in production.

The signing secret is encrypted with a key derived from `BETTER_AUTH_SECRET`. Changing
that secret leaves existing webhooks unable to sign: make a new secret for each in
Settings. A restore removes webhooks, as it removes MCP tokens.

## Catch and Throw together

Copy the contents (including `.env.example`) of [deploy/combined](../deploy/combined) to
`~/services/catch-throw/`, rename `.env.example` to `.env`, and copy Throw's backup/update
helpers beside `compose.yaml`. This example is for a **new** cluster; adding it does not
move an existing Catch deployment or touch its data.

The topology is one `pgvector/pgvector:pg17` container (matching Catch's production image),
separate `catch` and `throw` databases/owners, `catch`/`throw` app services, and
`catch-electric`/`throw-electric` services. Each Electric has its own volume and explicit
`ELECTRIC_REPLICATION_STREAM_ID` (`catch`/`throw`), since logical slot names are cluster-wide.
See [Electric configuration](https://electric.ax/docs/sync/api/config#electric_replication_stream_id).
Each app migrates only its own database at startup. Accounts, auth/Electric secrets, backup
and attachment volumes remain separate. Throw never accesses Catch's database or files.

Set `COMPOSE_PROFILES=catch,throw` for both, `catch` for Catch only, or `throw` for Throw only.
Fill all example credentials and URLs even for one profile, because Compose interpolates
all service definitions. Generate credentials independently with `openssl rand -hex 32`;
hex is safe in database URLs. `POSTGRES_PASSWORD` is the cluster administrator's password;
it is not given to either app. Plain app owners have CREATEDB for restore and REPLICATION
for Electric, with no superuser/CREATEROLE/host-file privileges and no normal CONNECT access
to the sibling database. Replication and shared resources still imply a shared administrative
trust boundary and shared outage/storage risks. Use separate Postgres containers when that
is unacceptable. Profile choice affects running apps; initialization creates both empty databases.

```bash
cd ~/services/catch-throw
chmod 600 .env
chmod +x init-databases.sh backup.sh update.sh
docker compose pull
docker compose up -d --wait
curl --fail http://127.0.0.1:3000/api/health  # Catch if enabled
curl --fail http://127.0.0.1:3100/api/health  # Throw if enabled
```

The example binds servers to loopback: proxy `notes.example.com` to 3000 and
`tasks.example.com` to 3100. For Docker Traefik, apply the preceding network pattern to
each app, replacing `app` with its service name and using separate router names/hostnames.
Keep both Electric services and Postgres off that external network.

Pin each image independently. Updating Throw changes only `THROW_IMAGE` and runs:

```bash
THROW_APP_SERVICE=throw ./update.sh
```

This backs up Throw, pulls only its image and recreates only its app service. Catch's
release/image and dependencies remain running. For Catch, use its own reviewed helper
adapted to target the `catch` service, or explicitly run its backup CLI before
`docker compose pull catch && docker compose up -d --no-deps --wait catch`.
Throw's helper assumes Throw's backup CLI and must not be used against arbitrary services.
Infrastructure/Postgres/Electric upgrades are separate operator work; app releases do not
upgrade these automatically. Take both apps' backups before a shared Postgres change.

`init-databases.sh` runs only on an empty Postgres volume. Changing `.env` passwords does
not alter existing roles: rotate them through SQL and update the connections together.
Adding profiles later finds the already-created empty database. Maintain a stable Compose
project name and service/volume names across copies/upgrades.

To bring existing Catch data alongside Throw: first export a verified Catch backup and its
attachments, preserve its auth secret, initialize the new combined cluster, restore with
Catch's documented CLI, verify counts/login/files, then switch the proxy. Keep the old stack
stopped with its volumes intact until the new one is verified. This feature neither modifies
Catch nor performs that migration. Do not attach its existing Postgres volume to a new
initializer and expect database/role creation to rerun.

Preview deployments use a separate Compose project, hostnames, databases and Electric
volumes. They never share production app databases. See [backups and rollback](backups.md)
for per-database recovery: deleting the combined Postgres volume would delete both apps.
