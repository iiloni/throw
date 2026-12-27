# Sharing from other apps: where the code is

A map of how text, links and files shared into Throw become tasks. [The index](README.md) says how paths are
shortened.

Decision: ADR 0026.

## The way of a share

1. **It arrives.**
   - On Android, `IncomingSharesPlugin.java` takes the intent and `IncomingShares.java` reads and keeps
     it, a folder per share, and copies its files there. `lib/nativeShares.ts`, started in
     `routes/__root.tsx`, moves the share into the inbox and each file once it is copied. It tells the
     plugin what to let go of (`take`, `release`, `acknowledge`).
   - On the web, the `/share` route in `sw.ts` puts it in the inbox (`captureWebShare`) and opens
     `routes/share.tsx`, which settles whose it is and goes on to the app or the sign-in page. The
     worker goes on storing the files meanwhile.
2. **It waits** in the inbox (`lib/shareInbox.ts`), which the page and the service worker share. This is
   also where text is cleaned and cut. `lib/shareClaims.ts` decides whose a share is. Neither may import
   `lib/collections.ts`, which opens an account's data. A file's bytes are a record of their own, and
   `onInboxChange` tells every tab when one has arrived.
3. **It opens.** `lib/incomingShares.ts`, started in `routes/_app.tsx`, lists the account's shares in
   `waitingShares`. `AppShell/useShareCapture.ts` opens the palette's capture window for the first of
   them. `lib/shareDraft.ts` splits it into a title and a description. The files are in
   `waitingFiles`, as they arrive while the window is open: `CaptureContent.tsx` lists them with
   `TaskFiles/StagedFiles.tsx`, and `checkSharedFiles` leaves out those the server would refuse.
4. **It is saved or canceled** with `saveShare` or `dismissShare` in `lib/incomingShares.ts`. The shell
   cancels when the palette closes. That does nothing for a share that was just saved. `finishSaved` attaches the files, also of a share
   whose app was closed before it had.

`signOutAccount`, `signOutCurrentAccount` and `finishSignOuts` in `lib/accounts.ts` clear the inbox.
Before that, `unattachedFileIds` (`lib/shareInbox.ts`) counts the files of saved shares that are not on
their task yet among the changes a sign-out would delete, and `finishSaved` attaches none meanwhile.

The limits are in `shareInbox.ts` and again in `IncomingShares.java`. Why a file was left out is a
`FileProblem`, by the same names on both sides.

## Testing

`e2e/sharing.spec.ts` puts shares in the inbox itself, as the development server has no service worker.
Its last test runs only against a production build: build the web app, serve `apps/web/dist` with `/api`
proxied to a dev stack (with that stack's own `Origin`, or it refuses to sign up), and run Playwright with `E2E_PWA=1` and `E2E_BASE_URL` set to that server.
