import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const workflow = readFileSync(
  new URL('../.github/workflows/ai-review.yml', import.meta.url),
  'utf8',
);

function requestScript() {
  const lines = workflow.split('\n');
  const body = lines.findIndex((line) => line.trim() === 'script: |');
  assert.notEqual(body, -1, 'Missing github-script body');
  const indent = lines[body].length - lines[body].trimStart().length + 2;
  const end = lines.findIndex(
    (line, index) => index > body && line.trim() !== '' && !line.startsWith(' '.repeat(indent)),
  );
  return lines
    .slice(body + 1, end === -1 ? undefined : end)
    .map((line) => line.slice(indent))
    .join('\n');
}

test('the label trigger avoids pull_request_target, which GitHub blocks on public repos', () => {
  assert.doesNotMatch(workflow, /^\s*pull_request_target:/m);
  assert.match(
    workflow,
    /^on:\n {2}pull_request:\n {4}branches: \[main\]\n {4}types: \[labeled\]\n/m,
  );
  assert.doesNotMatch(workflow, /actions\/checkout/);
});

const head = 'a'.repeat(40);

async function run(headRepo: string | null) {
  const calls: string[] = [];
  const notices: string[] = [];
  const pullRequest = { number: 7, head: { sha: head, repo: headRepo && { full_name: headRepo } } };
  const github = {
    paginate: async () => [],
    rest: {
      repos: {
        getCollaboratorPermissionLevel: async () => {
          calls.push('permission');
          return { data: { permission: 'admin' } };
        },
      },
      pulls: {
        get: async () => {
          calls.push('pull');
          return {
            data: {
              state: 'open',
              base: { ref: 'main' },
              head: { sha: head },
              labels: [{ name: 'ai review' }],
            },
          };
        },
      },
      issues: {
        listComments: () => undefined,
        createComment: async ({ body }: { body: string }) => {
          calls.push(`comment:${body.split('\n')[0]}`);
        },
      },
    },
  };
  await runInNewContext(`(async () => { ${requestScript()} })()`, {
    github,
    core: { notice: (message: string) => notices.push(message), info: () => undefined },
    context: {
      repo: { owner: 'iiloni', repo: 'throw' },
      runId: 1,
      payload: { pull_request: pullRequest, sender: { login: 'iiloni' } },
    },
  });
  return { calls, notices };
}

test('a same-repository PR posts the cubic request', async () => {
  const { calls } = await run('iiloni/throw');
  assert.deepEqual(calls, ['permission', 'pull', 'comment:@cubic-dev-ai review this PR']);
});

test('a fork PR, whose pull_request token is read-only, is skipped with a notice', async () => {
  for (const repo of ['someone/throw', null]) {
    const { calls, notices } = await run(repo);
    assert.deepEqual(calls, []);
    assert.match(notices[0] ?? '', /Fork PRs/);
  }
});
