# Pull requests and CI

Throw's [CI workflow](../.github/workflows/ci.yml) runs brand checks, lint, type checking
and script tests on PR updates. The [change classifier](../scripts/change-scope.ts) compares
the entire PR merge tree with its first parent. It selects package tests, builds and the
Docker-backed tests to run when approved. The required **`validation`** check enforces this
plan and requires `merge on pass`. Until a PR has that label, it reports
[`checks before approval`](#before-approval) instead. Adding `run e2e` forces the full plan,
including native builds, without granting approval.

| PR changes, ignoring documentation | Package tests and builds | Native Android | Docker tests on approval |
| --- | --- | --- | --- |
| Documentation alone | All | No | None |
| [Other files that only `check` tests](#documentation-only-changes) | All | No | None |
| Browser test helpers that at most 8 specs use, also beside specs, scripts and guides | None | No | Those specs in all applicable projects on one runner |
| Only added or modified `e2e/*.spec.ts` files | None | No | Those files in all applicable projects on one runner |
| `apps/web/src/` | Web | [If it uses the change](#native-android-build) | Desktop and mobile, plus API if specs also changed |
| `apps/server/src/` | Server | No | Desktop, mobile, API and Postgres |
| `apps/web/android/app/src/` alone | None | Yes | None |
| Everything else | All | [If it uses the change](#native-android-build) | Desktop, mobile, API and Postgres |

Web or server source changes may include specs. Shared code, dependencies, migrations,
other CI tooling, E2E helpers that more specs use, the settings of the test stacks, mixed application
areas, deletions of code, ambiguous paths and unreadable diffs take the full plan, though some of these
go without the Android build. The spec filter accepts simple filenames only.
The check runner runs ordinary unit tests once. The first mobile shard runs the server's
`*.integration.test.ts` files beside Postgres and the API project when required. Each of
the three desktop and three mobile shards gets its own stack and runs two tests at once. The API
project, the `@development` tests and a run of only changed specs go one test at a time.
Mobile E2E emulates Android in Chromium. The browser tests run against
[a production build](#the-production-build).

A failed download from Docker Hub is tried again up to three times, after 10, 20 and 40 seconds,
in both `ci.yml` and `e2e.yml`. [The script](../scripts/retry-docker-hub.sh) goes by the error the
command ended with, so a broken `Dockerfile`, a failed install or a server that doesn't start
still fails at once, and no test is ever repeated. Each repeat leaves a warning on the run.

### The production build

The job `build for browser tests` builds the production image once per run, and every machine that
runs browser tests starts it with `THROW_STACK=production ./scripts/dev.sh up`. That stack
([`docker-compose.e2e.yml`](../docker-compose.e2e.yml)) differs from a real server in four ways:

- **The web app was built with `E2E_SOURCE=1`**, which adds files at the source paths that tests
  import. The app's own files come from the same code and settings. Release builds never set it.
- **Caddy serves it over HTTP/2**, as a real proxy does, with a certificate made for that run.
- **The server runs with `NODE_ENV=development`**, because in production it refuses the `localhost`
  addresses that the tests use. That also turns off the limit on sign-in attempts.
- **It holds the sample data**, and registration is open.

Tests tagged `@development` can't run there. The first mobile shard also starts the dev stack, for
them and for the server's integration tests, and so does a run of chosen specs that has any. They report as the projects `desktop-development` and
`android-development`. The service worker's test runs only against the build.

`./scripts/dev.sh e2e-production <file>` does the same on your machine: it stops nothing of the dev
stack, builds, runs the file and removes what it made. Run `./scripts/dev.sh down` first when memory
is short. It leaves out the `@development` tests, which `./scripts/dev.sh e2e` runs.

A reused result always comes from the same kind of build, because `ci.yml` is part of the commit
or tree that has to match.

Approving a PR can reuse an earlier full suite on the same PR and exact merge commit.
CI checks current approval for the tested head before passing the gate. Only a verified
full suite can satisfy a full test request. See [What gets merged](#what-gets-merged)
for post-merge reuse and
[release setup](releases.md) for validation of tagged commits.

### Before approval

A PR without `merge on pass` gets **`checks before approval`** in place of `validation`. It
passes when the jobs that ran passed and fails when one failed; E2E that nobody has requested
yet is not a failure. GitHub blocks the merge while the required `validation` has not reported
("Expected — Waiting for status to be reported"), so a green draft still cannot merge.

GitHub goes by the latest `validation` on a commit, whichever run or PR it came from. A pass
that is already there therefore has to be answered with a failing `validation`, not with
silence. The gate keeps the name `validation`, and fails, on a PR without approval when:

- `merge on pass` was just removed;
- the head commit has any `validation` that did not fail, from this PR before it was reopened
  or relabeled, from another PR or branch with the same commit, or from an earlier attempt;
- the `waiting for approval` job, which looks for those just before the gate runs, was
  cancelled or could not read them;
- only the gate was rerun, so nothing looked for them again. **Re-run all jobs** clears this.

An approved run in which nothing failed also reports `checks before approval`, which clears a
red one that a draft run left on the same commit. A draft run that a newer one replaced
reports nothing.

After approval is withdrawn, `validation` stays red on that commit until the next push or a new
approval. Pushes to `main` and merge groups always report `validation`. The gate is never
skipped under that name, since GitHub counts a skipped check as a pass.

### Manual runs

CI started by hand (`gh workflow run ci.yml --ref <branch or tag>`) requires the full plan. It
reuses a full pass from an earlier manual or `main` run of the same commit, and after a failed
one it stops and asks for an explicit rerun of that run. It reports `validation` only when
`main` already contains the commit, as it does for a release tag. On any other commit it reports
**`manual checks`**, which passes or fails by what ran and never lets a PR merge. The commit
decides, not the name of the branch or tag. If GitHub can't say whether `main` contains it, the
run reports `manual checks` too, and a release that waits for that run is not affected.

A manual run uses the `ci.yml` of the branch or tag it runs on. A branch from before this rule
therefore keeps the old behavior, where a manual run can pass `validation` without approval,
until it takes in `main`.

### Chosen E2E tests

[`e2e.yml`](../.github/workflows/e2e.yml) runs the browser tests you name on GitHub, as often as
you ask. Use it for long runs, above all repeats of a flaky test, which otherwise take memory and
test slots on the development machine. It is never required, is not part of `validation` and says
nothing about whether a PR can merge. The branch has to be pushed and must contain `e2e.yml`.

```bash
node scripts/start-e2e.ts --ref <branch> -f specs='e2e/tasks.spec.ts e2e/tags.spec.ts'
node scripts/start-e2e.ts --ref <branch> -f specs=e2e/auth.spec.ts -f name='another site' \
  -f layout=both -f repeat=20 -f machines=3
gh run list --workflow e2e.yml --branch <branch>
gh run download <run id>
```

[The first command](../scripts/start-e2e.ts) prints the link of the run. With a `repeat` above 1 it
first waits until GitHub has room, for an hour at most, so agents run it in the background. Without
repeats it starts at once.

| Input | Meaning | Default |
| --- | --- | --- |
| `specs` | Spec files, separated by spaces. Empty means all, and then `name` is needed | none |
| `name` | Part of a test's name with its `describe` titles, as plain text. Capitals don't matter | none |
| `layout` | `desktop`, `android` or `both` | `desktop` |
| `repeat` | How often each test runs, over all machines together, up to 200 | 1 |
| `machines` | The most machines to use, 1 to 4 | 1 |
| `build` | `production`, as in CI, or `development` for the dev server | `production` |

- **Tests run without retries**, so one failure fails the run. The other tests still finish, which
  shows how often it fails.
- Each machine runs two tests at once on the production build, as CI's shards do, and one on the
  development server (`WORKERS` in `e2e.yml`). Repeats of one test can overlap each other, and
  `@api` tests too, which CI runs one at a time.
- [The script](../scripts/chosen-e2e.ts) divides either the repeats or the files over the
  machines, whichever is done sooner. It never starts a machine without work.
- With the production build, the tests tagged `@development` are left out, and the plan names the
  specs that have them. Run those with `-f build=development`.
- Tests tagged `@api` need no layout. They run once per repeat with any `layout`, also `both`.
- The run fails before any stack starts on a bad input, a spec that doesn't exist or has no test
  to run, or a name that matches nothing. It fails afterwards when the layout skipped all
  chosen tests, or all those in a spec you named.
- Each machine that fails uploads its Playwright report, screenshots and traces for 7 days. Every
  test records a trace here, unlike in CI, which makes tests about a fifth slower. A test that
  fails only on a quick page can then pass every time. Repeat such a test without traces:
  `./scripts/dev.sh e2e-production <file> --grep <pattern> --repeat-each=20 --retries=0 --workers=1`.
- Several runs on one branch don't cancel each other, or CI. The owner's repositories share 40
  machines, so ask for more than one only when a run would take long. A machine stops after
  60 minutes.
- A run on the newest commit of a PR adds its jobs to that PR's checks. A failure there doesn't
  block the merge, but `gh pr checks --watch` reports it, so add `--required` or repeat a flaky test
  on a branch of its own.
- It reads CI's caches and writes none.

### AI review

Optional [AI code review](ai-reviews.md) is requested separately with the `ai review`
label. It can run while a PR is a draft, is advisory, and does not authorize merging.
Agents recommend a review for higher-risk changes and add the label only when the owner asks
(see [AI code review](ai-reviews.md#when-an-agent-recommends-one)).
Wait for requested feedback and address useful findings before merge approval.
The AI request job and cubic's review are not part of the required `validation` check.

## GitHub repository setup

Throw is public and uses the same repository settings and default-branch ruleset as
Catch. The setup below was verified on 2026-10-13.

- The active **PR Checks** ruleset targets the default branch (`main`), requires a PR
  and the **`validation`** status check, and allows only squash merges into it.
- There are no bypass actors, including repository admins. Force pushes and deletion
  of the default branch are blocked.
- Required approving reviews are zero, and branches need not be up to date before
  merging (see [What gets merged](#what-gets-merged)).
- Repository-wide merge, squash and rebase methods are available, as in Catch; the
  ruleset restricts merges into `main` to squash.
- **Allow auto-merge** and **Automatically delete head branches** are enabled.
  Auto-merge availability does not enable it on individual PRs. The `merge on pass`
  label authorizes merging after validation; the workflow itself never merges.
  Agents normally squash-merge manually after checking intervening changes on `main`.
- Actions are enabled with all actions allowed, read-only default token permissions,
  and permission for Actions to create or approve PRs disabled. Individual workflows
  declare the permissions they need. Workflow runs from first-time fork contributors
  require approval.

To inspect or recreate the protection, open **Settings → Rules → Rulesets → PR Checks**.
Keep enforcement **Active**, target the default branch, leave the bypass list empty,
require pull requests with squash as the only merge method and zero approving reviews,
require `validation`, and block force pushes and deletions. Leave **Require branches
to be up to date before merging** off.

`validation` covers `check` and every job required by the plan. Requiring only E2E jobs
is insufficient because GitHub accepts conditionally skipped jobs as successful checks.
See [required-check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
and [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets).
Rulesets and auto-merge are available for public repositories on GitHub Free; keeping
Throw private while enforcing this protection would require GitHub Pro.

The `merge on pass`, `run e2e` and `ai review` labels already exist. If recreating the
repository, create them before using the workflows:

```bash
gh label create "merge on pass" --color 1D76DB --description "Functionality and design approved; merge when required checks pass"
gh label create "run e2e" --color FBCA04 --description "Run full E2E on GitHub; does not authorize merging"
gh label create "ai review" --color 1D76DB --description "Request an advisory cubic review; does not authorize merging"
```

For a solo maintainer, leave required approving reviews disabled unless someone else can
review: GitHub does not let a PR author approve their own PR. Draft status keeps a PR from
merging while its functionality is still being reviewed.

The workflow needs no new repository secrets or broad write permissions. An agent using
the CLI needs its own authenticated GitHub account/token with permission to push branches
and edit PRs. Actions' `GITHUB_TOKEN` does not trigger label workflows when it applies a
label; use the agent's normal GitHub login (or a separately configured GitHub App/PAT) for
that action. See [workflow token behavior](https://docs.github.com/en/actions/concepts/security/github_token).

## Everyday workflow

Agents follow this process by default for new features and code fixes, as specified in
[the agent guide](../AGENTS.md). Request the feature normally; the agent commits and pushes
reviewable changes and opens a draft PR assigned to its creator (`--assignee @me` when
using `gh pr create`). After reviewing functionality and design, apply
`merge on pass` yourself or tell the agent the feature is approved for merging after tests
pass. The agent then monitors checks for the latest commit, investigates and fixes
failures, pushes updates and continues until it verifies the authorized PR is merged.
Opening a PR or enabling auto-merge alone does not finish the task.

Agents add existing descriptive labels while opening a draft, using a small set that
matches the change:

| Label | Use for |
| --- | --- |
| `enhancement` | New features or improvements |
| `bug` | Fixing defects |
| `documentation` | Substantive documentation changes |
| `accessibility` | Accessibility improvements or fixes |
| `maintenance` | CI, build tooling, dependencies, refactoring or test infrastructure |

Only adding or removing `run e2e` or `merge on pass` changes the test plan.
Other label events skip CI jobs in a separate concurrency group, leaving any active
run and its required check alone. Ordinary PR work does not require inventing new labels or adding unrelated
labels such as `duplicate`, `invalid` or `wontfix`.

Write the PR description for a reviewer who has not seen the conversation, in
[the template](../.github/pull_request_template.md)'s sections, also when creating the PR through
a CLI or API. Remove its instructional comments and empty optional notes.

- Lead with the feature, improvement or fix and what it enables or changes. Include motivation
  or a before/after example when useful; a linked issue is optional. Simple PRs need only a short
  paragraph plus validation.
- **Try it** has at most five things to check, where to find each, and what the owner has to
  decide. With nothing to see, it says "Nothing to see; approve on the checks."
- Report validation as passed, failed or still pending, with material limitations. Add
  screenshots or recordings of visual changes when available, and link relevant issues and docs.
- Leave out conversation history and abandoned approaches unless they explain a tradeoff the
  reviewer needs. Update the title and description when the scope changes.

Agents assign a reused PR to its author too. A branch still on a worktree placeholder name
(`t3/<id>`) is renamed first, to the Conventional Commit type and a short description
(`docs/squash-merge-policy`), so CI runs once against the final name.

1. Work on a branch and open a draft PR targeting `main`. Push iterations while reviewing
   functionality and design. Use targeted local E2E for affected specs or cases with the host-scaled
   worker count:

   ```bash
   ./scripts/dev.sh e2e e2e/projects.spec.ts --grep 'create'
   ```

   Reserve `--workers=1` for low-memory hosts or isolating a flaky test. Leave `merge on pass`
   absent. For sweeping changes that benefit from broad regression
   coverage (shared navigation, sync or test infrastructure, for example), agents may
   request the full GitHub suite before approval:

   ```bash
   gh pr edit <number> --add-label 'run e2e'
   ```

   Keep the PR a draft. This label grants no permission to merge or enable auto-merge.
   Adding it starts full E2E; later pushes rerun the suite while it remains. After the
   requested E2E jobs finish, inspect their results and remove the label if upcoming
   commits do not need another full run:

   ```bash
   gh pr edit <number> --remove-label 'run e2e'
   ```

   Keep it while fixing E2E failures or iterating on sweeping changes that still warrant
   full coverage. Reapply it when another full run is justified. Wait until the run
   finishes before removing it, since changing a CI label cancels superseded runs. Removing
   it triggers ordinary checks and skips E2E when `merge on pass` is absent.
   Ordinary changes use targeted local tests
   and rely on the required tests before merge; do not run full local E2E as a
   routine finishing check. An explicit user request can also justify an early full run.
2. Once functionality and design are approved for merging after tests pass, mark the PR
   ready and add `merge on pass` (for a documentation-only change this runs no E2E):

   ```bash
   gh pr ready <number>
   gh pr edit <number> --add-label "merge on pass"
   gh pr checks <number> --watch
   ```

   After a push, wait until that push's CI run is listed before adding `merge on pass` or
   `run e2e`:

   ```bash
   gh run list --workflow ci.yml --commit "$(git rev-parse HEAD)"
   ```

   Runs started together cancel each other, and the one that survives may be the push's, which
   doesn't know about the label. If that happened, don't rerun the label's cancelled run: GitHub
   counts a required check only from the workflow's newest run on the commit, and a rerun keeps
   its old place. Remove the label, wait until the run that starts is listed, and add the label
   again.

   Approval means the owner is done testing by hand, so the agent also stops the worktree's
   stack with `./scripts/dev.sh down` while CI runs. If a failure needs local work, it runs `up`
   again and `down` once that is finished.

3. Keep the label while fixing test failures. Each subsequent commit reruns the
   selected checks. Pushes and CI label edits cancel older runs. Download screenshots
   and retry traces from the failed workflow's artifacts to investigate. A flaky Playwright
   retry still fails CI, matching the local configuration.
   If fixing a failure changes approved functionality or design, disable pending auto-merge,
   return the PR to draft, remove `merge on pass` and obtain renewed approval before
   reapplying it.
4. When `validation` passes, check what reached `main` since the branch last included
   it, then merge:

   ```bash
   git fetch origin main
   git diff --stat HEAD...origin/main
   gh pr merge <number> --squash
   ```

   A branch behind `main` still merges, and every update reruns the selected tests, so leave
   the branch alone when the new commits touch neither the files nor the behavior the PR
   changes. When they do, or the branch conflicts, merge `main` into the branch, review
   how the two changes combine, fix what does not fit, run targeted checks and push, then
   wait for validation again. Also update to pick up a fix for a failure that came from
   `main`. Auto-merge skips this look; enable it only when nothing
   else is close to merging. Use a Conventional Commit title for a squash merge.

To return to feature iteration, disable any pending auto-merge, make the PR a draft and
remove `merge on pass`. Removing the label withdraws merge authorization and triggers a
new run that fails `validation`. A pass from before stays until that run reports, so disable
auto-merge and make the PR a draft first. E2E continues if `run e2e` remains; remove both labels to
stop requesting the full suite.
To repeat the same test plan, use **Re-run all jobs** on the latest CI run that
ran the tests. If the commit has a newer CI run, that can't unblock the merge; remove and add the
label instead (step 2 above). A manual rerun runs fresh checks using the original event's label state.
Applying `merge on pass` after a passing draft run can reuse those test results for the
same merge commit.
If the merge commit changed or evidence is unavailable, CI runs the suite again.

## Targeted Firefox testing

The default local and CI projects use Chromium for desktop and Android emulation, plus
the API project. Firefox is an opt-in desktop project: agents run the affected cases for
navigation/transitions, scrolling and fixed/sticky layers, focus/keyboard management,
browser API support, and bugs reported in Firefox or a Firefox-based browser such as Zen.
Other features do not need another browser run or a second full suite.

Install the Playwright browser once on the host, then use the same worktree stack and
test queue:

```bash
pnpm exec playwright install firefox
E2E_FIREFOX=1 ./scripts/dev.sh e2e e2e/projects.spec.ts --project=firefox
```

The environment variable makes the project available; `--project=firefox` selects it
without rerunning the Chromium projects. Leaving the variable unset preserves the default
project list. This adds no Firefox jobs to CI. Record the actual browser version tested;
Playwright's Firefox build can differ from the reported Firefox/Zen version, and desktop
Firefox does not establish coverage for Android Firefox or a native APK.

For visual bugs, check painted frames before, during and after the interaction. Computed
styles or DOM visibility alone do not prove that a capture is painted. Firefox's screenshot
API can [omit active view transitions](https://bugzilla.mozilla.org/show_bug.cgi?id=2008417).
For those transitions, run headed Firefox on an isolated virtual display (for example,
Xvfb on Linux) and capture that display with FFmpeg's `x11grab`, keeping recordings outside
the checkout. Continue to run the test through `./scripts/dev.sh e2e`; capture only the
isolated test display. Ordinary screenshots remain useful outside a view transition.

### Firefox baseline

Throw has no recorded Firefox baseline yet. Catch's test counts, failing specs and
issue references do not establish a baseline for Throw. Confirm a failure on the
unchanged base revision with the same browser and targeted cases before treating it as
pre-existing. Record the commit, actual browser version, tested cases and results when
establishing a Throw baseline.

## Documentation-only changes

A change needs no E2E when every file it touches is one the app, its image and its tests
never load. [`scripts/change-scope.ts`](../scripts/change-scope.ts) holds the list:

- `docs/**`
- Markdown in the repository root (`README.md`, `AGENTS.md`, `DEVELOPMENT.md`, ...)
- `.github/pull_request_template.md`, `LICENSE`, `.gitignore` and `cubic.yaml`

Everything else counts as code, including Markdown anywhere else (a fixture is test
input), workflows, scripts and the files CI itself runs from. A change that mixes the
two is code. A renamed file counts under both its old and its new path, and a change the
workflow cannot read counts as code. Add a path to the list only when nothing that runs
reads it.

On a PR, some other files need only `check` too: `.claude/`, `foundation.json`, unit tests, and the
release and gate scripts that `change-scope.ts` lists. Unit tests that need Postgres, lie among the
routes or are used by anything but unit tests keep the larger plan, and so does a PR with one other
file. The scheduled full run on `main` is the safety net for this.

For such a change:

- `check` still runs: lint, type checks, unit tests and builds.
- `merge on pass` does not start E2E, and `validation` passes on `check` alone. The label
  is still required, because it records approval, so an unlabeled documentation PR reports
  `checks before approval` and stays blocked like any other.
- `run e2e` still starts the full suite, and `validation` then waits for it. Agents do not add it
  to such a PR.
- The push to `main` runs `check` alone as well. That run is green without being a full pass.
  Manual CI requests and merge groups always run everything.

A batch push or missing base on `main` counts as code.

## What gets merged

PR checkout uses GitHub's temporary merge commit, combining the PR branch with its base.
Conflicting PRs need their conflicts resolved and another push before PR CI can run.

A branch does not have to be up to date with `main` to merge. Requiring that made every
merge invalidate the passing result of every other approved PR, so several ready PRs
each waited for a rebase and another full suite per merge ahead of them. A PR's result
therefore covers `main` as it stood when its run started, and two PRs that each pass can
still break `main` together. The agent's look at what landed since (step 4 above) is
there for the changes that overlap.

A squash changes the commit id even when its files are identical. After approval,
`validation` records the PR number, tested merge commit, first parent, Git tree and test
scope. On a single squash, `main` independently determines which PR tests the diff
requires. [The reuse helper](../scripts/pr-ci-reuse.ts) verifies the merged PR and its
latest successful gate against that parent and tree. It checks the jobs for exactly
that scope or a full suite, following an approval back to the draft's full test run
when needed. For example, a spec-only pass can cover the same spec-only squash. It accepts a PR
without the [Android build](#native-android-build) only if the squash needs none either.
A changed base, tree mismatch, failed latest run or missing evidence means that `main` runs
`check` itself. An explicit rerun bypasses PR tree reuse.

For both release channels, [Release](../scripts/wait-for-ci.ts) first looks for a full
pass on the exact tagged commit. Otherwise it waits for pending CI and independently
checks the approved PR using the same verifier, and accepts it only if the PR ran the full suite,
the Android build included.
A partial pass is not enough, since the commit before it may only have been checked. The tag must
point to the squash, with the tested tree and single parent. Skipped jobs on `main` alone never
qualify. Missing or mismatched evidence triggers full CI on the tag.
Failed CI on the commit still requires an explicit retry. Manual CI (including that
fallback) and merge groups never use PR tree evidence.

Agents finish with their own PR merged and do not watch `main` afterwards. When a
[full run](#full-runs-on-main) fails, the maintainer starts an agent for that. An agent whose PR
fails on something that also fails on `main` reports it rather than fixing it in that PR.

### Full runs on `main`

After a merge, `main` runs `check` at most. It does not run the browser tests, the Android build
or the tests that need Postgres. Its `validation` then says that it is not a full pass.

Every 4 hours, CI runs the full suite on the newest commit instead, unless that commit already
passed or failed one. GitHub can start it late. The `schedule` in `ci.yml` is the only switch:
without it, every merge runs the full suite again and the rules below stop applying.

**When a full run fails**, whether the schedule, a tag or a person started it, the job
`repeat failures` repeats each failed test 10 times by itself on the same commit, and stops at
the first failure. Its result says what to do. Nothing watches these runs or reruns them, so the
maintainer looks at them, or has an agent do it:

- **It is red, so something failed again:** treat it as a real fault. The run's summary names it. If
  the summary names nothing, the job's own setup broke: rerun the failed jobs as below.
- **It is green, so nothing did:** rerun the failed jobs once they have all ended, with
  `gh run rerun <run id> --failed`. If they fail again, treat it as a real fault. The repeats run
  alone, so green doesn't rule out a fault that only shows with a second test on the machine.
- **It was skipped**, for example because a job was cancelled: rerun the failed jobs as well.
- **No full run started:** start one with `gh workflow run ci.yml --ref main`.

**No release while a full run on `main` is red.** That includes promoting an older preview. It
starts as soon as one of the run's jobs has failed or was cancelled, also while other jobs or the
repeats still run. It ends when that commit, or a later one, passes a full run. To release the fix
itself, tag it: Release starts the full run it needs. Rerunning a full run that had already passed
blocks older releases until the rerun ends. Tags from before this rule still release without it.

The workflow also handles `merge_group: checks_requested`: every merge group runs full
validation without needing a PR label. If the repository later adopts a merge queue,
enable it in GitHub's branch settings; queue availability depends on the repository and
GitHub plan. The queue tests the proposed combination with current `main` and preceding
queued PRs. See [merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).

Local work still must pass `./scripts/dev.sh check` before finishing. Local E2E should be
targeted. Use `run e2e` on GitHub when early full coverage is justified.

## Native Android build

`android build` belongs to the native, web and full plans. Only a PR that changes nothing the build
uses goes without it. `needsAndroid` in [`change-scope.ts`](../scripts/change-scope.ts) decides:

| A PR changes | Android build |
| --- | --- |
| Only documentation, `.claude/`, `foundation.json`, web, server or shared source, server migrations, `e2e/`, the Dockerfile, the root Compose files, `.env.example`, `playwright.config.ts`, or the shell, `.mjs`, test, release and gate scripts | No |
| One of these that `vite.config.ts`, `capacitor.config.ts`, the web app's `package.json`, a Gradle file, `build-channel.ts` or `dev-server.ts` names by its path, such as `packages/shared/src/releases.ts` | Yes |
| Anything else, such as `apps/web/android/`, those configs, `scripts/e2e-source.ts`, `index.html`, `public/`, `throw-brand/`, a `package.json`, the lockfile, `patches/`, a workflow or an unknown path | Yes |
| A deletion or rename, or a change CI can't read | Yes |

One file that needs the build is enough. `run e2e`, the [full runs on `main`](#full-runs-on-main),
manual runs and merge groups always build. A script that the job starts itself has to be added to
those rules, which are [shared](rules/shared-files.md); none is now.

`check` still bundles the web app, and so does the build for browser tests, but both only for the dev
channel. A fault that only the Android build shows, or one in just the stable or preview bundle, can
therefore reach `main`, where the next full run finds it. A [release](releases.md) never takes such a
PR for a full pass, so right after one it may first need a full run of its own, which it starts
itself. Taking `merge on pass` off such a PR and adding it again on the same commit also runs its
tests again.

The job syncs and compiles dev, stable and preview debug APKs
on one runner with JDK 21 and SDK 36, and runs each flavor's Robolectric unit tests
(`test<Flavor>DebugUnitTest`, such as `AppIconsTest` for the launcher aliases). It uses Gradle caching, no emulator or signing secrets.
`validation` requires it to succeed, as well as `check` and the requested E2E jobs, and accepts a skipped
build only when the PR's plan leaves it out. The E2E `android` project still means a Chromium phone viewport,
not a physical device or emulator.
