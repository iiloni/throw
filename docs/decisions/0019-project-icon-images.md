# 0019: Uploaded project icons sync as rows

Status: accepted

A project can show an uploaded image as its icon (THR-189), most often an app's own icon.
The image has to show wherever the project does, offline included, on the web app and on
Android, and has to go into the server's backups like everything else (ADR 0011).

Images are small enough to sync whole. The app draws every upload into a 256 px square of
WebP or PNG, which is a few kilobytes and at most 64 KiB, so each project's image is one row of
`project_icons` (base64 `data`) that Electric syncs like any other table. It lands in the
signed-in account's device database (ADR 0002), so it shows offline with the project and is
kept apart per account (ADR 0016) without anything else; Postgres backups and restores carry
it, and purging a project or its workspace takes it by cascade. The client renders it as a
`data:` URL, which the app's content security policy already allows for images.

The alternative was an image endpoint, cached by URL in the service worker or the Cache API.
Bearer tokens (not cookies) authenticate requests, so an `<img>` could not load a guarded URL
itself; the app would fetch, cache per account and evict by hand, and Android would need the
same outside the service worker. Syncing reuses what already works for every other row.

The project's `icon` names the image as `custom:<hash>` (the first 32 hex characters of its
SHA-256, so it fits the column's 40), which keeps the project row the one place that says
which icon it has: older apps draw it as the default folder, and an older app choosing a
bundled icon removes the image. Only the server writes a custom reference, and only for the
image stored for that project; a bundled icon or none from any client or MCP deletes the
image in the same transaction, so nothing is left orphaned.

Uploading is online only. The server checks the PNG or WebP header itself (type, square, 16
to 512 px) and never stores SVG: the app rasterizes SVG on the device. Removing an image is
an ordinary project update, so it queues offline. Servers advertise `customProjectIcons`.
