# Sharing from other apps: where the code is

A map of how text and links shared into Throw become tasks. [The index](README.md) says how paths are
shortened.

Decision: ADR 0026.

## The way of a share

1. **It arrives.**
   - On Android, `IncomingSharesPlugin.java` takes the intent and `IncomingShares.java` reads and keeps
     it, a folder per share. `lib/nativeShares.ts`, started in `routes/__root.tsx`, moves it into the
     inbox and then tells the plugin to let go of it.
   - On the web, the `/share` route in `sw.ts` puts it in the inbox and opens `routes/share.tsx`, which
     settles whose it is and goes on to the app or the sign-in page.
2. **It waits** in the inbox (`lib/shareInbox.ts`), which the page and the service worker share. This is
   also where text is cleaned and cut. `lib/shareClaims.ts` decides whose a share is. Neither may import
   `lib/collections.ts`, which opens an account's data.
3. **It opens.** `lib/incomingShares.ts`, started in `routes/_app.tsx`, lists the account's shares in
   `waitingShares`. `AppShell/useShareCapture.ts` opens the palette's capture window for the first of
   them. `lib/shareDraft.ts` splits it into a title and a description.
4. **It is saved or canceled** with `saveShare` or `dismissShare` in `lib/incomingShares.ts`. The shell
   cancels when the palette closes. That does nothing for a share that was just saved.

`signOutAccount`, `signOutCurrentAccount` and `finishSignOuts` in `lib/accounts.ts` clear the inbox.

## Adding files

`files` in a stored share, and in the plugin's `share.json`, is there for them and always empty. They
need wider filters in `AndroidManifest.xml` and `files` in `share_target` (`vite.config.ts`), copying in
`IncomingShares.java` (Catch's `IncomingSharesPlugin.copy`), reading them in `lib/nativeShares.ts` and
`captureWebShare`, and attaching them in `saveShare` before it finishes the share, which deletes them.

## Testing

`e2e/sharing.spec.ts` puts shares in the inbox itself, as the development server has no service worker.
Its last test runs only against a production build: build the web app, serve `apps/web/dist` with `/api`
proxied to a dev stack, and run Playwright with `E2E_PWA=1` and `E2E_BASE_URL` set to that server.
