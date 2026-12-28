---
paths:
  - "foundation.json"
  - "apps/server/src/db/walNudge.integration.test.ts"
  - "apps/server/src/db/walNudge.test.ts"
  - "apps/server/src/db/walNudge.ts"
  - "apps/web/android/app/src/main/java/org/iloni/throwtasks/HapticFeedbackPlugin.java"
  - "apps/web/android/app/src/main/java/org/iloni/throwtasks/ResumeRepaint.java"
  - "apps/web/android/app/src/main/java/org/iloni/throwtasks/SystemTheme.java"
  - "apps/web/android/app/src/test/java/org/iloni/throwtasks/ResumeRepaintTest.java"
  - "apps/web/android/app/src/test/java/org/iloni/throwtasks/SystemThemeTest.java"
  - "apps/web/src/base.css"
  - "apps/web/src/lib/motion.test.ts"
  - "apps/web/src/lib/motion.ts"
  - "apps/web/src/lib/shapeRetry.test.ts"
  - "apps/web/src/lib/shapeRetry.ts"
  - "e2e/fixtures.ts"
  - "scripts/android-device.sh"
  - "scripts/android-device.test.ts"
  - "scripts/change-scope.ts"
  - "scripts/changelog.ts"
  - "scripts/chosen-e2e.test.ts"
  - "scripts/chosen-e2e.ts"
  - "scripts/ci-check.sh"
  - "scripts/ci-validation.sh"
  - "scripts/foundation.ts"
  - "scripts/memory-limit.sh"
  - "scripts/memory-limit.test.ts"
  - "scripts/pr-ci-reuse.test.ts"
  - "scripts/pr-ci-reuse.ts"
  - "scripts/repeat-failures.test.ts"
  - "scripts/repeat-failures.ts"
  - "scripts/retry-docker-hub.sh"
  - "scripts/retry-docker-hub.test.ts"
  - "scripts/smaller-plan.test.ts"
  - "scripts/start-e2e.test.ts"
  - "scripts/start-e2e.ts"
  - "scripts/turn-queue.sh"
  - "scripts/turn-queue.test.ts"
  - "scripts/wait-for-ci.test.ts"
  - "scripts/wait-for-ci.ts"
  - "scripts/worktree-processes.sh"
---

# Files shared through foundation

`foundation.json` lists the files kept the same in Catch, Throw, Bounce and Dial through
[foundation](https://github.com/iiloni/foundation) (ADR 0024). `check` and CI fail when one was
edited only here. To change one:

1. Edit and test it here as usual.
2. Carry the edit into a worktree of the `foundation` checkout beside this repo, on a new branch:
   `node scripts/foundation.ts propose <worktree>`. Open a draft PR there that names every app it
   affects. The owner approves it like any other PR.
3. Once it has merged, run `node scripts/foundation.ts sync` here and commit the result with the
   change that needed it. The other apps get their own sync PRs.

If this app has to go first or needs a lasting difference, add the file to `forks` in
`foundation.json` with the reason. Foundation's sync PRs (`foundation/sync`) merge when CI passes,
without another approval; leave them alone unless one fails.
