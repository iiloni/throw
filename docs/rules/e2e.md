---
paths:
  - "e2e/**"
  - "playwright.config.ts"
---

# End-to-end tests

- Run the affected specs or cases with `./scripts/dev.sh e2e <file> [--grep <pattern>]` and the
  host-scaled worker count. Reserve `--workers=1` for low-memory hosts or isolating a flaky test.
  When to run Firefox or the full suite is in `docs/ci.md`.
- Import `test`, `expect` and Playwright types from `./fixtures` in E2E specs. Its browser
  fixture restarts app loads that Chromium drops with `net::ERR_NETWORK_CHANGED` when
  another stack changes the host's networks. The app retries its own data requests.
- E2E setup goes through `e2e/helpers.ts`: `signUp` makes the account through the API and
  stores its session as the app does, then opens the app. A setup that opens its own page
  afterwards calls `signUpUnopened`, as the board fixtures do, so that the app loads once.
- An E2E test that only uses `request` is tagged `@api` and runs once in the `api` project
  instead of once per layout. A test of behavior no layout changes (sync, the outbox) skips
  one layout with `test.skip(isMobile, reason)`, provided another test in the file still
  drives the same screens on both.
- E2E tests run against the dev server, which serves each module at its source path. A test
  can `import('/src/lib/tasks.ts')` inside `page.evaluate` to drive the app's own actions
  without UI (`e2e/tasks-offline.spec.ts`).
- The dev server has no service worker, so a page cannot load code offline in development.
  E2E tests for offline behavior cut off `/api` instead, with `cutOffServer` in
  `e2e/server-connection.ts` (see `e2e/projects.spec.ts`), or `serverSwitch` in
  `e2e/taken-helpers.ts` to hold back the streams first. Never cut the server off with a
  `page.route` or `context.setOffline` alone: a request that is already open goes on, and a
  production build keeps one per table for up to 20 seconds, which still brings changes. For a
  test that needs the browser itself offline, call `endOpenRequests` after `setOffline`. A
  `page.route` is for blocking or answering single paths, or for a request that has to stay open.
- A shape's first response (`offset=-1`) is the shape as Electric first built it, not as it
  is now. Tests read a shape with `shapeRows` in `e2e/helpers.ts`, which follows its log.
- Raw shape messages (what `shapeRows` returns) hold every value as a string: booleans are
  `true` in a snapshot but `t` in later changes, and `jsonb` is a JSON string.
- Dev stacks set `REGISTRATION=open`; production needs invites after the first signup, which
  becomes admin (ADR 0018).
- Traces slow every E2E test, so only the rerun of a failed test records one
  (`playwright.config.ts`). A test that passes on its rerun is reported as flaky, which fails CI.
