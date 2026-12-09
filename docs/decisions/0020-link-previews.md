# 0020: Link previews for the web links in tasks

Status: accepted

Task descriptions and comments often point at a page: a spec, a design, a bug report on
another tracker. A bare address says little about where it goes. Catch solved this for notes
(its ADR 0006); Throw ports that pipeline (THR-31), adapted to workspaces, and leaves out
Catch's gallery faces, underlays, capture form and bookmarklet.

**Links, not blocks.** Previews are derived from the links in a task's description and its
comments (`extractLinks` / `taskLinks` in `packages/shared/src/links.ts`: link marks and bare
addresses, in reading order, keyed by the URL without its fragment). Mentions
(`throw-mention:`), other schemes, hosts without a dot and addresses with a user name or
password are not links for this. Previews are never stored in the text, so Markdown, MCP, the
editor and webhooks keep the plain link. A task shows at most 20.

**Fetched by the server, per workspace.** A write that adds a web link (a device's or MCP's
task create, description update, comment create or edit) adds a `pending` row to
`link_previews` (keyed by workspace and URL, ADR 0004) in its own transaction, and its commit
wakes the preview worker through `LISTEN`. The worker fetches each pending URL once, however
many workspaces link it, fills the rows and Electric syncs them as the read-only
`link-previews` shape. Rows a restart left pending are picked up at startup. A failed preview
is tried again when a write links it again, at most daily, or from its card's Refresh
(`POST /api/link-previews/refresh`, members only). `LINK_PREVIEWS=false` turns fetching off:
links then show as their address.

**Previewed as they are typed.** A description is saved only when its task closes, so the
server has not seen a link while it is being written. The open task reads its links from the
draft instead (`draftLinks`, which waits on an address still being typed at the end of its
text), and once typing pauses for 600 ms asks the server to queue the ones without a row
(`POST /api/link-previews`, members only, at most 20). It is a hint, like the webhooks' typing
heartbeat: the save queues the same links, so a failed request stays silent. The server may
fetch a link the writer then deletes before saving; the row holds only what the page shows
anyone, and stays like a link removed from saved text.

**Safe fetching.** Anyone who can write a task can make the server request a URL. Every
request and redirect goes through the webhooks' address policy (ADR 0015) with no trusted
hosts: every address a name resolves to must be public, and the socket is handed exactly the
checked addresses, so a rebinding name cannot swap in a private one. Time (10 s), redirects
(5) and bodies (1.5 MiB of a page's head, 8 MiB per image, 1 MiB per icon) are capped, and
credentials in URLs are refused. Pages are scanned, not parsed into a DOM, for Open Graph and
Twitter tags, the title, icons and `theme-color`. `LINK_PREVIEW_ALLOW_LOOPBACK` lets the E2E
page server on loopback through, and is refused in production.

**Images are copies.** Thumbnails (WebP, fit in 720 px) and icons (64 px PNG) are downloaded
and resized with sharp, and stored in `link_preview_assets` named by the SHA-256 of their
bytes, so opening a task never tells a third party. They are public web content, served
without a session or protocol header at `/api/link-previews/assets/:hash` (an `<img>` cannot
send the Android app's bearer header) and cached as immutable. Sharp is the server's one
native dependency: the image is assembled once on the build machine, so its deploy installs
sharp's prebuilt binaries for both Linux CPUs it ships to, and
`scripts/check-deployed-modules.mjs` allows only those.

**Color is only a hue.** A preview's color is the OKLCH hue of the site's `theme-color`, or
else the dominant hue of its icon; grays give none. The client applies one quiet lightness
and chroma per theme (`[data-link-tint]` in `styles.css`), as it does for tag colors, so a
loud brand reads like a calm one and contrast holds.

**Where previews show.** In the task's links, after its related tasks and GitHub links: the
side column of a desktop pane at least 620 px wide (ADR 0012), and the Links tab on phones and
narrower panes. A web link to a pull request or issue the task already has as a GitHub link
is left out (`withoutGithubLinks` in `lib/linkPreviews.ts`), so one item never shows twice.
Each card is Catch's link card (thumbnail, title and site on the site's hue) and opens its
link; its menu copies or shares the link, and Refresh fetches it again once the server has a
row. Before that (offline, or an older server) the card shows the address. Catch's note-only
actions (a gallery face, hiding a preview, showing it in the note) have no task counterpart.
Cards stay off the board.

## Consequences

- The server advertises `linkPreviews`; the client holds the shape back until it does. No
  protocol change: older clients ignore the new shape and endpoint, and newer clients on an
  older server show address-only cards and offer no refresh that would fail.
- The collection is a background collection (THR-214), so a cold start never waits on it.
- Previews are best effort and eventually consistent. Hiding a single preview is not offered
  yet: it would need a synced list on the task, as Catch's `hidden_links`.
- Assets are never deleted yet. They are small and shared, but a cleanup of unreferenced ones
  will be needed eventually. Backups carry them with the database.
