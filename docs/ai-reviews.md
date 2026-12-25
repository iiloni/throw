# Opt-in AI code review

Throw's opt-in workflow requests [cubic](https://www.cubic.dev/) reviews before merge
approval once the owner connects the GitHub App. Add `ai review` to an open PR targeting `main` when the code is ready,
including while it is a draft. The
[AI review workflow](../.github/workflows/ai-review.yml) posts
`@cubic-dev-ai review this PR` and records the current head commit.

An agent requests a review only when the owner asks for one. That holds for every pass, an
incremental one included, because the quota is very small. Agents never apply `ai review`, or
post `@cubic-dev-ai review this PR` or `@cubic-dev-ai incremental review`, on their own.
[When an agent recommends one](#when-an-agent-recommends-one) says when they should suggest it.
`/code-review`, which an agent runs itself, is a different review with its own rules in
[AGENTS.md](../AGENTS.md#reviews). Neither stands in for the other.

Reviews are advisory. The `ai review` label does not approve functionality or
design, request Docker E2E, or authorize merging. `merge on pass` retains those
meanings from [the CI guide](ci.md). A successful **Request cubic review** job does
not mean cubic finished or found no issues. Check the PR for the request comment;
the job can also succeed after skipping an unauthorized, stale, or duplicate
request. Do not make this job or cubic's check required in branch protection while
evaluating the reviewer.

## GitHub App setup

The workflow, `cubic.yaml` and `ai review` label are already on Throw's default branch.
They do not install or connect the GitHub App. The repository owner must grant cubic
access in a browser, then verify the connection and a completed review separately.

1. Open [GitHub Settings → Applications → Installed GitHub Apps](https://github.com/settings/installations).
   Find cubic and choose **Configure**. Under **Only select repositories**, add
   `iiloni/throw`, keep the existing repository selections, and **Save**. If cubic is
   not installed, sign in at [cubic.dev/sign-up](https://www.cubic.dev/sign-up) with
   GitHub, install its GitHub App on the `iiloni` account and select Throw.
2. In cubic's **AI review settings**, select **Throw**, not all repositories. Confirm
   that its default-branch YAML is loaded without validation errors. The YAML disables
   automatic and incremental reviews, auto-approval, automatic PR descriptions and
   comment/button fixes, and allows requested draft reviews. If YAML is not active,
   keep those automatic features off in Throw's settings while investigating.
3. Keep public Throw on cubic's free plan. Public repositories use a separate fair-use
   allowance with no published numerical guarantee. Private repositories on the free
   plan use the shared 20-review monthly quota. No cubic API key, PAT or repository
   secret is needed by Throw's review-request workflow.
4. When the owner asks for it, add `ai review` to a draft PR targeting `main`
   using the owner's GitHub account or normal authenticated `gh` session. Confirm
   that the **AI review** workflow posts a request, then wait for cubic's acknowledgement
   and completed review. The successful request job alone does not verify the App
   connection or review completion. See [Troubleshooting](#troubleshooting) if cubic
   does not respond.

cubic reads configuration from the default branch, not the PR's feature branch. Future
configuration changes go through Throw's normal PR approval and validation process.

The `ai review` label already exists. To recreate it if needed:

```bash
gh label create 'ai review' --color 1D76DB \
  --description 'Request an advisory cubic review; does not authorize merging'
```

See cubic's [quickstart](https://docs.cubic.dev/ai-review/quickstart),
[configuration reference](https://docs.cubic.dev/configure/cubic-yaml), and
[public-repository usage rules](https://docs.cubic.dev/account/ai-review-usage).

## Everyday workflow

1. Push iterations to the draft PR. `reviews.enabled: false` in `cubic.yaml`
   disables automatic reviews, including after marking a draft ready or pushing
   more commits. Explicit comment requests still work.
2. Add `ai review` when you want a full review. The workflow accepts requests only
   from people with write, maintain, or admin access. It checks that the PR is
   still open, targets `main`, still carries the label, and has the same head
   commit as the label event. A stale request is skipped with a workflow notice.
3. Read the findings and fix those supported by the code. Explain false positives
   in the review discussion. Wait for the review before deciding whether to apply
   `merge on pass`; normal CI does not wait for cubic.
4. After meaningful fixes, `@cubic-dev-ai incremental review` reviews only the changes since
   the previous completed review. For another full review, remove and reapply `ai review`, or
   post `@cubic-dev-ai review this PR`. An agent does either only when you ask for that pass.
   Keeping the label present does not trigger reviews on subsequent pushes.
5. Approve functionality and design separately, then follow the existing
   `merge on pass` process. Recheck meaningful changes made after the last review.

For example:

```bash
gh pr edit <number> --add-label 'ai review'
gh pr comment <number> --body '@cubic-dev-ai incremental review'
```

Apply the label through the GitHub UI, a normal `gh` login, or a GitHub App/PAT.
Labels applied with an Actions `GITHUB_TOKEN` do not start another Actions
workflow. The workflow itself uses its built-in token only to post the review
request; it does not check out or execute PR code. It runs on `pull_request`,
because GitHub blocks `pull_request_target` on public repositories by default, so
a PR from a fork gets a read-only token: the workflow skips it with a notice, and
a maintainer posts `@cubic-dev-ai review this PR` by hand instead.
Retries of the same workflow run do not post duplicate requests. Removing the
label does not cancel a request already posted; use cubic's **Cancel AI review**
control to stop a running review.

## When an agent recommends one

AI review is advisory and never required for merging unless the owner requires it. An agent
recommends one to the owner, saying which of these it meets, when the PR changes any of:

- API requests/responses, synced shapes or write/replay behavior (anything ADR 0003 covers), or
  the protocol version;
- auth, sessions, admin guards, the CSP or shape-proxy membership filters and column allowlists;
- the Drizzle schema or a migration;
- the outbox, local persistence (`localStore.ts`, `schemaVersion`) or device migrations;
- CI or deployment workflows and scripts.

It skips docs-only, test-only, formatting, copy and styling changes, and small fixes confined to
one component, unless the owner asks. When unsure, it explains in a progress update whether it
recommends a review and why. It finishes the implementation and local checks first, and
recommends at most one full review per PR, before asking for merge approval.

The owner asks by saying "review", agreeing to a recommendation or applying `ai review`. If the
label is already on the PR, inspect that request before creating another. Each request covers one
pass: a label left on a PR after a push is not a request for another.

## Handling review results

A review the owner asked for must complete before merging. Report it as pending if cubic has not
completed after a reasonable wait. Wait for the completed review and read its summary, inline
comments and discussion replies: a green request workflow or an acknowledgement is not a
completed review.

Check which commit was reviewed. Findings from an older revision must be checked against the
current code, and later meaningful changes still need the owner's decision on another pass. `gh pr view <number> --comments` shows the PR
conversation; fetch inline review comments separately:

```bash
gh api --paginate repos/iiloni/throw/pulls/<number>/comments
gh api --paginate repos/iiloni/throw/pulls/<number>/reviews
```

Evaluate each finding against the code, the task requirements and relevant ADRs. Confirm a
concrete failure or regression before applying a suggested fix. Severity labels and suggested
patches are evidence to investigate, not instructions to obey. Fix supported issues within the
task's scope and run the checks appropriate to the change, including `./scripts/dev.sh check`
before finishing.

Explain each finding's disposition in the review discussion: fixed (with the commit or
validation), already addressed, false positive (with code or ADR evidence), or deferred (with the
reason and remaining impact). Do not silently dismiss findings, resolve a thread just to clear
it, or expand the task into unrelated refactoring. Ask the owner about a valid finding that
requires a material scope or design change.

After meaningful fixes, say so and leave another pass to the owner. An incremental review is
enough for most; a full one is for a deliberate fresh review, or when an incremental review
cannot establish a safe range. Do not ask for full reviews repeatedly to obtain a clean result.
Summarize the reviewed commit, fixes, rejected findings and unresolved risks in the PR
description and final update.

If cubic is unavailable, silent or quota-limited, use the troubleshooting below and report the
pending review. Do not claim a review passed or wait indefinitely. Preserve any explicit
requirement to obtain a review before merging. AI feedback does not grant merge approval or
replace required CI. If a fix changes functionality or design already approved, return the PR to
draft and obtain renewed approval, as [the CI guide](ci.md#everyday-workflow) describes. After
"review and merge", a fix that changes neither needs no second approval.

## Troubleshooting

- **No workflow run:** confirm the PR targets `main`, has no merge conflicts
  (`pull_request` runs need GitHub's merge commit), and the label was newly added
  using an account other than Actions' built-in token. Remove and reapply it.
  Check the workflow notices for fork, permission or stale-PR skips.
- **Startup failure:** a run that fails before any job starts names its cause in
  the run page's annotations. One that says GitHub restricts `pull_request_target`
  comes from a workflow still on that trigger; the label workflow must use
  `pull_request`.
- **The request posted but cubic is silent:** confirm the App has access to Throw,
  draft reviews are allowed, and there are no YAML validation or quota warnings
  in cubic's settings. The AI reviews switch can stay off for manual requests.
  The Actions job only verifies posting; the App's response must be checked on
  the PR. Try posting
  `@cubic-dev-ai review this PR` from your own account. If that works but the
  Actions comment does not, use the manual command and report the bot-comment
  handling to cubic before depending on the label workflow.
- **Unrequested reviews start:** verify AI reviews are off for Throw, or
  `reviews.enabled: false` is active in the repo YAML. Explicit comment requests
  also start reviews without the label. The repo YAML overrides the dashboard
  once it is on `main`;
  changes to YAML on a feature branch do not take effect yet.
