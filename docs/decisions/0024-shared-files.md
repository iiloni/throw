# 0024. Shared files come from foundation

Status: accepted (2026-12-23, owner decision)

## Context

[0001](0001-stack.md) copied Catch's infrastructure and left sharing until keeping copies in step
cost more than coupling the apps. Porting by hand was meant to keep copied code in step. A comparison of Catch, Throw and Bounce
on 2026-12-23 found 16 fixes that had reached some of the apps that need them but not all.
Dial is about to become the fourth copy.

## Decision

Files that should be the same in every app live in
[`iiloni/foundation`](https://github.com/iiloni/foundation). Throw commits its own copies at their
usual paths. `foundation.json` records the commit they came from and a hash of each, and
`scripts/foundation.ts` syncs them, fails `check` when one was edited only here, and carries such
edits back.

- **Copies, not a package.** A build, a release or an old checkout needs nothing from foundation, and
  a shared change reaches Throw only through a PR that passes Throw's own CI.
- **Sync PRs have a standing approval.** They merge when CI passes. The change itself was approved in
  foundation, with every affected app named.
- **What is shared stays narrow**: for now the test queue, worktree process handling, the changelog,
  the CI scripts and the E2E page fixtures. Product code, schemas, authentication, signing and
  workflow files stay in Throw.
- A file can leave at any time, for good or for one urgent fix, by listing it under `forks` with a
  reason.

## Consequences

- One fix to a shared file is one approval, then one automatic PR per app.
- A mistake in a shared file reaches every app that takes it. Each app's CI is the guard, so a shared
  file needs tests that run in the apps.
- Code that is not shared is still ported by hand. Foundation's `tools/port-check.ts` lists fixes whose
  file also exists in a sibling.
- CI needs to reach GitHub to compare `foundation.json` with foundation. A local `check` does not.
