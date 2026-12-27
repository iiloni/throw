#!/usr/bin/env node
// Explicitly disposable: never reads an operator's .env or reuses a Compose project.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const project = `throw_smoke_${randomBytes(6).toString('hex')}`;
const image = `throw:smoke-${project}`;
const work = mkdtempSync(join(tmpdir(), 'throw-production-'));
const secret = () => randomBytes(32).toString('hex');
const envFile = join(work, '.env');
const override = join(work, 'override.yaml');
writeFileSync(
  envFile,
  `${Object.entries({
    COMPOSE_PROFILES: 'throw',
    THROW_IMAGE: image,
    POSTGRES_PASSWORD: secret(),
    CATCH_DATABASE_PASSWORD: secret(),
    THROW_DATABASE_PASSWORD: secret(),
    CATCH_AUTH_SECRET: secret(),
    THROW_AUTH_SECRET: secret(),
    CATCH_ELECTRIC_SECRET: secret(),
    THROW_ELECTRIC_SECRET: secret(),
    CATCH_URL: 'http://localhost:3000',
    THROW_URL: 'http://localhost:3000',
  })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`,
  { mode: 0o600 },
);
writeFileSync(
  override,
  `services:\n  throw:\n    ports: !override\n      - '127.0.0.1::3000'\n    environment:\n      AUTH_RATE_LIMIT: false\n`,
);
// A server updated without the attachments volume in its Compose file.
const withoutFiles = join(work, 'without-files.yaml');
writeFileSync(
  withoutFiles,
  `services:\n  throw:\n    volumes: !override\n      - throw_backups:/data/backups\n`,
);
const compose = [
  'compose',
  '--project-name',
  project,
  '--env-file',
  envFile,
  '--project-directory',
  join(root, 'deploy/combined'),
  '-f',
  join(root, 'deploy/combined/compose.yaml'),
  '-f',
  override,
];
function run(args, { capture = false, input, allowFailure = false } = {}) {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    input,
    stdio: capture || input !== undefined ? ['pipe', 'pipe', 'pipe'] : 'inherit',
  });
  if (!allowFailure && result.status !== 0) {
    if (capture) process.stderr.write(result.stderr ?? '');
    throw new Error(`Docker ${args[0]} failed (${result.status})`);
  }
  return result.stdout?.trim() ?? '';
}
const dc = (args, options) => run([...compose, ...args], options);
const sql = (query, database = 'throw', role = 'throw') =>
  dc(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      role,
      '-d',
      database,
      '-At',
    ],
    { capture: true, input: query },
  );
try {
  run([
    'build',
    '--target',
    'production',
    '--build-arg',
    'THROW_CHANNEL=preview',
    '--build-arg',
    'THROW_VERSION=0.0.1-preview',
    '-t',
    image,
    '.',
  ]);
  dc(['up', '-d', '--wait', '--wait-timeout', '180']);
  const address = dc(['port', 'throw', '3000'], { capture: true });
  let base = `http://${address}`;
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  // Set before any device opens a shape, by an owner that is no superuser.
  assert.equal(
    sql(
      "SELECT count(*) FROM pg_class WHERE oid IN ('tasks'::regclass, 'workspace_members'::regclass) AND relreplident = 'f';",
    ),
    '2',
  );
  const web = await fetch(base);
  assert.match(await web.text(), /Throw/);
  const metadata = await fetch(`${base}/build.json`);
  assert.equal(metadata.headers.get('cache-control'), 'no-store');
  assert.match((await metadata.json()).id, /^[\da-f-]{36}$/);
  dc([
    'exec',
    '-T',
    'throw',
    'node',
    '--input-type=module',
    '-e',
    `import { readFileSync, readdirSync } from 'node:fs';
     const id = JSON.parse(readFileSync('/app/web/build.json', 'utf8')).id;
     if (!readdirSync('/app/web/assets').filter(f => f.endsWith('.js')).some(f => readFileSync('/app/web/assets/' + f, 'utf8').includes(id))) throw new Error('Client and build.json IDs differ');`,
  ]);
  const worker = await fetch(`${base}/sw.js`);
  assert.equal(worker.headers.get('cache-control'), 'no-store');
  assert.match(await worker.text(), /SKIP_WAITING/);
  const signup = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' },
    body: JSON.stringify({ email: 'smoke@example.com', name: 'Smoke', password: secret() }),
  });
  if (!signup.ok) throw new Error(`Sign-up failed (${signup.status}): ${await signup.text()}`);
  const token = signup.headers.get('set-auth-token');
  const { user } = await signup.json();
  assert.ok(token);
  const updates = await fetch(`${base}/api/updates`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.deepEqual(await updates.json(), { version: '0.0.1-preview', channel: 'preview' });
  const protocol = await fetch(`${base}/api/compatibility`).then((response) => response.json());
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Throw-Protocol': String(protocol.max),
  };
  const invite = await fetch(`${base}/api/admin/invites`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label: 'restore fixture' }),
  });
  assert.equal(invite.status, 201);
  const { token: inviteToken } = await invite.json();
  const guest = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://localhost:3000',
      'X-Throw-Invite': inviteToken,
    },
    body: JSON.stringify({ email: 'guest@example.com', name: 'Guest', password: secret() }),
  });
  assert.equal(guest.status, 200);
  const { user: guestUser } = await guest.json();
  const claim = () =>
    JSON.parse(
      sql(
        "SELECT json_build_object('at', used_at, 'by', used_by) FROM invites WHERE label = 'restore fixture';",
      ),
    );
  const savedClaim = claim();
  assert.equal(savedClaim.by, guestUser.id);
  assert.ok(Number.isFinite(Date.parse(savedClaim.at)));
  const savedInviteHash = sql("SELECT token_hash FROM invites WHERE label = 'restore fixture';");
  assert.match(savedInviteHash, /^[a-f0-9]{64}$/);
  const inventoryResponse = await fetch(`${base}/api/mcp-tokens`, { headers });
  assert.equal(inventoryResponse.status, 200);
  const inventory = await inventoryResponse.json();
  const issued = await fetch(`${base}/api/mcp-tokens`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: inventory.workspaces[0].id, name: 'Backup smoke test' }),
  });
  assert.equal(issued.status, 201);
  await issued.body.cancel();
  assert.equal(sql('SELECT count(*) FROM mcp_tokens;'), '1');
  const id = randomUUID();
  sql(`INSERT INTO workspaces (id, name, position) VALUES ('${id}', 'before backup', 'a1');`);
  const projectId = randomUUID();
  const statusId = randomUUID();
  const taskId = randomUUID();
  const releaseId = randomUUID();
  const connectionId = randomUUID();
  sql(`
    INSERT INTO projects (id, workspace_id, name, key, color, position)
      VALUES ('${projectId}', '${id}', 'Smoke', 'SMK', 'teal', 'a0');
    INSERT INTO statuses (id, workspace_id, project_id, name, category, position, is_default)
      VALUES ('${statusId}', '${id}', '${projectId}', 'Done', 'done', 'a0', true);
    INSERT INTO tasks (id, workspace_id, project_id, status_id, number, title, position, priority)
      VALUES ('${taskId}', '${id}', '${projectId}', '${statusId}', 1, 'Ship', 'a0', 1);
    INSERT INTO github_releases (id, workspace_id, project_id, repo, tag_name, url, source, is_draft, is_prerelease, published_at)
      VALUES ('${releaseId}', '${id}', '${projectId}', 'example/app', 'v1', 'https://github.com/example/app/releases/tag/v1', 'release', false, false, now());
    INSERT INTO task_github_releases (id, workspace_id, project_id, task_id, release_id, matched_by)
      VALUES (gen_random_uuid(), '${id}', '${projectId}', '${taskId}', '${releaseId}', 'window');
    INSERT INTO github_connections (id, workspace_id, repository, webhook_token, encrypted_webhook_secret)
      VALUES ('${connectionId}', '${id}', 'example/app', 'smoke-webhook-token-0000000000000', 'v1.smoke');
    INSERT INTO project_github_connections (project_id, connection_id, workspace_id)
      VALUES ('${projectId}', '${connectionId}', '${id}');
    INSERT INTO project_github_settings (project_id, pr_merged_status_id)
      VALUES ('${projectId}', '${statusId}');
  `);
  sql(`INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ('${id}', '${user.id}', 'owner');`);
  const announce = (attachment, name, mimeType, size) =>
    fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: attachment, taskId, name, mimeType, size }),
    });
  const uploads = [];
  for (const [path, mimeType, details] of [
    ['e2e/fixtures/video.mp4', 'video/mp4', '320|180|1000|12|true'],
    ['apps/web/public/apple-touch-icon.png', 'image/png', '180|180|||true'],
    ['LICENSE', 'text/plain', '||||false'],
  ]) {
    const attachment = randomUUID();
    const bytes = readFileSync(join(root, path));
    assert.equal((await announce(attachment, path, mimeType, bytes.length)).status, 201);
    const sent = await fetch(`${base}/api/attachments/${attachment}/content`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': mimeType },
      body: bytes,
    });
    assert.equal(sent.status, 200, path);
    assert.equal((await sent.json()).state, 'ready');
    assert.equal(
      sql(
        `SELECT concat_ws('|', coalesce(width::text, ''), coalesce(height::text, ''),
           coalesce(duration_ms::text, ''), coalesce(frame_rate::text, ''), has_preview::text)
         FROM attachments WHERE id = '${attachment}';`,
      ),
      details,
      path,
    );
    uploads.push({ id: attachment, bytes, preview: details.endsWith('true') });
  }
  const access = await fetch(`${base}/api/attachments/access`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ids: uploads.map((upload) => upload.id) }),
  });
  const { links } = await access.json();
  const checkFiles = async () => {
    for (const upload of uploads) {
      const { path } = links.find((link) => link.id === upload.id);
      const original = await fetch(`${base}${path}`);
      assert.equal(original.status, 200);
      assert.ok(upload.bytes.equals(Buffer.from(await original.arrayBuffer())));
      const part = await fetch(`${base}${path}`, { headers: { Range: 'bytes=5-9' } });
      assert.equal(part.status, 206);
      assert.ok(upload.bytes.subarray(5, 10).equals(Buffer.from(await part.arrayBuffer())));
      const preview = await fetch(`${base}${path}&preview=true`);
      assert.equal(preview.status, upload.preview ? 200 : 404);
      if (upload.preview) assert.equal(preview.headers.get('content-type'), 'image/webp');
      await preview.arrayBuffer();
    }
  };
  await checkFiles();
  // GitHub connections, the projects that follow them and their rules are server-only.
  const githubTables = [
    'github_connections',
    'project_github_connections',
    'project_github_settings',
  ];
  const entityId = randomUUID();
  sql(`
    INSERT INTO structure_activity
      (id, workspace_id, entity_id, entity_type, kind, changes, txid)
    VALUES ('f0000000-0000-4000-8000-000000000000', '${id}', '${entityId}', 'project',
            'created', '[]', '9223372036854775806'),
           ('10000000-0000-4000-8000-000000000000', '${id}', '${entityId}', 'project',
            'updated', '[]', '9223372036854775807');
  `);
  const cursorGeneration = sql('SELECT generation FROM change_feed_generation;');
  sql(
    "CREATE TABLE smoke_sibling (value text); INSERT INTO smoke_sibling VALUES ('Catch stays intact');",
    'catch',
    'catch',
  );
  assert.equal(sql('SELECT count(*) FROM session;'), '2');
  const made = dc(['exec', '-T', 'throw', 'node', 'dist/backups/cli.mjs', 'create'], {
    capture: true,
  });
  const name = made.split(/\s/)[0];
  assert.match(name, /^throw-backup-.*-manual.zip$/);
  dc(['exec', '-T', 'throw', 'node', 'dist/backups/cli.mjs', 'inspect', name]);
  // Without the volume it starts and works, and takes no files into the container's own disk.
  dc(['-f', withoutFiles, 'up', '-d', '--no-deps', '--wait', 'throw']);
  base = `http://${dc(['port', 'throw', '3000'], { capture: true })}`;
  const without = await fetch(`${base}/api/compatibility`).then((response) => response.json());
  assert.equal(without.attachments, false);
  assert.equal((await fetch(`${base}/api/mcp-tokens`, { headers })).status, 200);
  const refused = await announce(randomUUID(), 'lost.txt', 'text/plain', 4);
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).code, 'NO_STORAGE');
  dc(['up', '-d', '--no-deps', '--wait', 'throw']);
  base = `http://${dc(['port', 'throw', '3000'], { capture: true })}`;
  await checkFiles();
  sql(`UPDATE workspaces SET name = 'after backup' WHERE id = '${id}';`);
  sql('DELETE FROM attachments;');
  dc(['exec', '-T', 'throw', 'sh', '-c', 'rm -r /data/attachments/*']);
  sql(`DELETE FROM github_releases WHERE id = '${releaseId}';`);
  sql("DELETE FROM invites WHERE label = 'restore fixture';");
  // Restore into the same live tables; observe their identity as Electric does.
  const oid = sql("SELECT 'public.workspaces'::regclass::oid;");
  // What a killed restore leaves, which this one clears up without being a superuser.
  sql('CREATE DATABASE throw_restore_0123456789ab;');
  // Stopped by itself while an app waits for changes and a browser holds a connection. Docker kills
  // a server that does not stop after 10 s, with exit code 137.
  const readShape = (query) => fetch(`${base}/api/shapes/workspaces?${query}`, { headers });
  let shape = await readShape('offset=-1');
  let resume = '';
  for (;;) {
    assert.equal(shape.status, 200);
    await shape.text();
    const at = (name) => shape.headers.get(`electric-${name}`) ?? '';
    resume = `offset=${at('offset')}&handle=${at('handle')}`;
    if (shape.headers.has('electric-up-to-date')) break;
    shape = await readShape(resume);
  }
  let polling = true;
  const poll = readShape(`${resume}&live=true`)
    .catch(() => null)
    .finally(() => {
      polling = false;
    });
  const silent = connect(Number(new URL(base).port), '127.0.0.1').on('error', () => {});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.ok(polling, 'The app waits for changes');
  const container = dc(['ps', '-q', 'throw'], { capture: true });
  const stopping = Date.now();
  dc(['stop', 'throw']);
  const stopped = Date.now() - stopping;
  assert.equal(run(['inspect', '-f', '{{.State.ExitCode}}', container], { capture: true }), '0');
  assert.ok(stopped < 5000, `Stopping took ${stopped} ms`);
  await poll;
  silent.destroy();
  dc(['run', '--rm', '-T', 'throw', 'node', 'dist/backups/cli.mjs', 'restore', name, '--yes']);
  assert.equal(sql(`SELECT name FROM workspaces WHERE id = '${id}';`), 'before backup');
  assert.equal(
    sql(
      `SELECT tag_name FROM github_releases JOIN task_github_releases ON github_releases.id = release_id WHERE task_id = '${taskId}';`,
    ),
    'v1',
  );
  assert.equal(
    sql("SELECT token_hash FROM invites WHERE label = 'restore fixture';"),
    savedInviteHash,
  );
  assert.deepEqual(claim(), savedClaim);
  assert.notEqual(sql('SELECT generation FROM change_feed_generation;'), cursorGeneration);
  assert.equal(
    sql(
      `SELECT string_agg(kind, ',' ORDER BY txid, feed_order, id) FROM structure_activity
       WHERE entity_id = '${entityId}' AND pg_visible_in_snapshot(txid, pg_current_snapshot());`,
    ),
    'created,updated',
  );
  assert.equal(sql('SELECT count(*) FROM session;'), '0');
  assert.equal(sql('SELECT count(*) FROM mcp_tokens;'), '0');
  for (const table of githubTables) assert.equal(sql(`SELECT count(*) FROM ${table};`), '0', table);
  assert.equal(sql("SELECT 'public.workspaces'::regclass::oid;"), oid);
  assert.equal(sql('SELECT value FROM smoke_sibling;', 'catch', 'catch'), 'Catch stays intact');
  assert.equal(
    sql(
      "SELECT count(*) FROM pg_database WHERE datname LIKE 'throw_restore_%';",
      'postgres',
      'postgres',
    ),
    '0',
  );
  dc(['up', '-d', '--no-deps', '--wait', 'throw']);
  base = `http://${dc(['port', 'throw', '3000'], { capture: true })}`;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  // The files are back, with previews made again.
  await checkFiles();
  // Force a release change: startup must back up before migrating/serving the app.
  dc([
    'exec',
    '-T',
    'throw',
    'sh',
    '-c',
    'grep -q 0.0.1-preview /data/backups/.last-version && echo 0.0.0-preview > /data/backups/.last-version',
  ]);
  dc(['restart', 'throw']);
  base = `http://${dc(['port', 'throw', '3000'], { capture: true })}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    if ((await fetch(`${base}/api/health`).catch(() => null))?.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const listed = dc(['exec', '-T', 'throw', 'node', 'dist/backups/cli.mjs', 'list'], {
    capture: true,
  });
  assert.match(listed, /-update.zip/);
  dc([
    'exec',
    '-T',
    'throw',
    'sh',
    '-c',
    `printf '%s' '${JSON.stringify({ schedule: { enabled: true, time: '00:00', timeZone: 'UTC', keep: 2 }, lastRunDate: null })}' > /data/backups/schedule.json`,
  ]);
  dc(['restart', 'throw']);
  base = `http://${dc(['port', 'throw', '3000'], { capture: true })}`;
  let scheduled = '';
  for (let attempt = 0; attempt < 60; attempt++) {
    scheduled = dc(['exec', '-T', 'throw', 'node', 'dist/backups/cli.mjs', 'list'], {
      capture: true,
      allowFailure: true,
    });
    if (scheduled.includes('-scheduled.zip')) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.match(scheduled, /-scheduled.zip/);
  console.log(
    'PASS: production boot/migrations/web metadata, attachments with video posters, refusing them without a volume, non-superuser backup/restore with files, session and MCP token exclusion, table identity, sibling database preservation, scratch cleanup, a clean stop with an app connected, pre-update and scheduled backups.',
  );
} catch (error) {
  dc(['logs', '--tail', '80', 'throw'], { allowFailure: true });
  throw error;
} finally {
  dc(['down', '--volumes', '--remove-orphans'], { allowFailure: true });
  run(['image', 'rm', image], { allowFailure: true });
  rmSync(work, { recursive: true, force: true });
}
