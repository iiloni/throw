import { ReadableStream } from 'node:stream/web';
import { act, renderHook } from '@testing-library/react';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
const auth = vi.hoisted(() => ({ token: null as string | null }));
vi.mock('./auth', () => ({ getAuthToken: () => auth.token }));
const fetcher = vi.fn();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
/** Rows as Electric answers with them. */
const rows = () => new Response('[]', { headers: { 'electric-handle': '1' } });
const compatible = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };
const newer = { min: API_PROTOCOL_VERSION + 1, max: API_PROTOCOL_VERSION + 1 };
const WORKSPACE = '0199a0a0-0000-7000-8000-000000000101';
const READ_AT = '2026-12-01T10:00:00.000Z';
beforeEach(() => {
  vi.resetModules();
  fetcher.mockReset();
  auth.token = null;
  localStorage.clear();
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('client compatibility transport', () => {
  it('keeps comment read writes queued when a downgraded server loses the route', async () => {
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, commentReads: true }))
      .mockResolvedValueOnce(json({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(json(compatible));
    const { api } = await import('./api');
    const { commentReadsSupported } = await import('./compatibility');
    const body = {
      reads: [
        { taskId: '0199a0a0-0000-7000-8000-000000000001', readAt: '2026-01-01T00:00:00.000Z' },
      ],
    };
    await expect(api.markCommentReads(body)).rejects.toThrow('Waiting for a server update');
    expect(commentReadsSupported()).toBe(false);
    await expect(api.markCommentReads(body)).rejects.toThrow('Waiting for a server update');
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://throw.example/api/compatibility',
      'https://throw.example/api/comment-reads',
      'https://throw.example/api/compatibility',
    ]);
  });

  it('keeps the comment read shape alive when a downgraded server loses it', async () => {
    const url = 'https://throw.example/api/shapes/comment-reads';
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, commentReads: true }))
      .mockResolvedValueOnce(json({ error: 'Shape not found' }, 404))
      .mockResolvedValueOnce(json(compatible));
    const { commentReadsShapeFetch } = await import('./shapeFetch');
    (await import('./startupPhases')).startupPhases.releaseRemoteSync();
    const { checkCompatibility, commentReadsSupported } = await import('./compatibility');
    const pending = commentReadsShapeFetch(url);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(commentReadsSupported()).toBe(false);
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, commentReads: true }))
      .mockResolvedValueOnce(rows());
    await checkCompatibility(true);
    await expect(pending.then((response) => response.status)).resolves.toBe(200);
    expect(fetcher.mock.lastCall?.[0]).toBe(url);
  });

  it('holds notification reads and settings back from a server without them', async () => {
    fetcher.mockResolvedValueOnce(json(compatible));
    const { api } = await import('./api');
    const { notificationsSupported } = await import('./compatibility');
    await expect(
      api.markNotificationsRead({ workspaceId: WORKSPACE, before: READ_AT }),
    ).rejects.toThrow('Waiting for a server update');
    await expect(api.notificationSettings()).rejects.toThrow('Waiting for a server update');
    await expect(api.updateNotificationSettings({ newTasks: true })).rejects.toThrow(
      'Waiting for a server update',
    );
    await expect(api.muteProjectNotifications(WORKSPACE, true)).rejects.toThrow(
      'Waiting for a server update',
    );
    expect(notificationsSupported()).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps notification reads queued when a downgraded server loses the route', async () => {
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, notifications: true }))
      .mockResolvedValueOnce(json({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(json(compatible));
    const { api } = await import('./api');
    const { notificationsSupported } = await import('./compatibility');
    const body = [{ taskId: WORKSPACE, readAt: READ_AT }];
    await expect(api.markNotificationsRead(body)).rejects.toThrow('Waiting for a server update');
    expect(notificationsSupported()).toBe(false);
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://throw.example/api/compatibility',
      'https://throw.example/api/notifications/read',
      'https://throw.example/api/compatibility',
    ]);
  });

  it('drops a catch-up for a workspace the user has left', async () => {
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, notifications: true }))
      .mockResolvedValueOnce(json({ error: 'Workspace not found' }, 404))
      .mockResolvedValueOnce(json({ ...compatible, notifications: true }));
    const { api, ApiError } = await import('./api');
    await expect(
      api.markNotificationsRead({ workspaceId: WORKSPACE, before: READ_AT }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it.each([
    ['notifications', 'notifications', 'notificationsShapeFetch', 'notificationsSupported'],
    ['attachments', 'attachmentSync', 'attachmentsShapeFetch', 'attachmentSyncSupported'],
  ] as const)(
    'keeps the %s shape alive when a downgraded server loses it',
    async (shape, capability, shapeFetch, supported) => {
      const url = `https://throw.example/api/shapes/${shape}`;
      fetcher
        .mockResolvedValueOnce(json({ ...compatible, [capability]: true }))
        .mockResolvedValueOnce(json({ error: 'Shape not found' }, 404))
        .mockResolvedValueOnce(json(compatible));
      const heldFetch = (await import('./shapeFetch'))[shapeFetch];
      (await import('./startupPhases')).startupPhases.releaseRemoteSync();
      const compatibility = await import('./compatibility');
      const pending = heldFetch(url);
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
      expect(compatibility[supported]()).toBe(false);
      fetcher
        .mockResolvedValueOnce(json({ ...compatible, [capability]: true }))
        .mockResolvedValueOnce(rows());
      await compatibility.checkCompatibility(true);
      await expect(pending.then((response) => response.status)).resolves.toBe(200);
      expect(fetcher.mock.lastCall?.[0]).toBe(url);
    },
  );

  it('keeps release management requests off older servers', async () => {
    fetcher.mockResolvedValueOnce(json(compatible));
    const { api } = await import('./api');
    await expect(api.githubReleases('project')).rejects.toThrow('server update');
    await expect(
      api.createGithubRelease('project', { repo: 'a/b', tagName: 'v1' }),
    ).rejects.toThrow('server update');
    await expect(api.setGithubReleaseBinding('project', 'release', 'task', true)).rejects.toThrow(
      'server update',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps the GitHub stream idle on older protocol-1 servers and starts it after an upgrade', async () => {
    const url = 'https://throw.example/api/shapes/task-github-links';
    fetcher.mockResolvedValueOnce(json(compatible));
    const { githubLinksShapeFetch } = await import('./shapeFetch');
    (await import('./startupPhases')).startupPhases.releaseRemoteSync();
    const { checkCompatibility } = await import('./compatibility');
    const pending = githubLinksShapeFetch(url);
    await checkCompatibility();
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://throw.example/api/compatibility',
    ]);
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, githubTaskLinks: true }))
      .mockResolvedValueOnce(rows());
    await checkCompatibility(true);
    await expect(pending.then((r) => r.status)).resolves.toBe(200);
    expect(fetcher.mock.lastCall?.[0]).toBe(url);
  });

  it('keeps the release stream idle on older protocol-1 servers and starts it after an upgrade', async () => {
    const url = 'https://throw.example/api/shapes/github-releases';
    fetcher.mockResolvedValueOnce(json(compatible));
    const { githubReleasesShapeFetch } = await import('./shapeFetch');
    (await import('./startupPhases')).startupPhases.releaseRemoteSync();
    const { checkCompatibility } = await import('./compatibility');
    const pending = githubReleasesShapeFetch(url);
    await checkCompatibility();
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual([
      'https://throw.example/api/compatibility',
    ]);
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, githubReleases: true }))
      .mockResolvedValueOnce(rows());
    await checkCompatibility(true);
    await expect(pending.then((r) => r.status)).resolves.toBe(200);
    expect(fetcher.mock.lastCall?.[0]).toBe(url);
  });

  it('keeps color writes queued on a protocol 1 server without status color', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({ txid: null }));
    const { api } = await import('./api');
    const { CompatibilityError, useStatusColorSupport } = await import('./compatibility');
    const { result } = renderHook(useStatusColorSupport);
    await expect(api.updateStatus('id', { color: null })).rejects.toBeInstanceOf(
      CompatibilityError,
    );
    expect(result.current).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(api.updateStatus('id', { name: 'Review' })).resolves.toEqual({ txid: null });

    fetcher
      .mockResolvedValueOnce(json({ ...compatible, statusColor: true }))
      .mockResolvedValueOnce(json({ txid: 42 }));
    const colored = {
      id: 'id',
      projectId: 'project',
      name: 'Review',
      category: 'active',
      position: 'a0',
      isDefault: false,
      color: 'mint',
    } as const;
    await act(async () => {
      await expect(api.createStatus(colored)).resolves.toEqual({ txid: 42 });
    });
    expect(result.current).toBe(true);
    expect(JSON.parse(fetcher.mock.lastCall?.[1].body)).toEqual(colored);
  });

  it('distinguishes MCP instruction writes from editing instructions in Settings', async () => {
    const { checkCompatibility, useMcpInstructionWritesSupport, useMcpSettingWritesSupport } =
      await import('./compatibility');
    const { result } = renderHook(useMcpInstructionWritesSupport);
    // A server from between the two has the instruction tools but not the settings ones (THR-332).
    const { result: settings } = renderHook(useMcpSettingWritesSupport);
    const settingsOnly = { ...compatible, workflowInstructions: true };
    fetcher
      .mockResolvedValueOnce(json({ ...settingsOnly, mcpInstructionWrites: true }))
      .mockResolvedValueOnce(
        json({ ...settingsOnly, mcpInstructionWrites: true, mcpSettingWrites: true }),
      )
      .mockResolvedValueOnce(json(settingsOnly));
    await act(() => checkCompatibility(true));
    expect([result.current, settings.current]).toEqual([true, false]);
    await act(() => checkCompatibility(true));
    expect([result.current, settings.current]).toEqual([true, true]);
    await act(() => checkCompatibility(true));
    expect([result.current, settings.current]).toEqual([false, false]);
  });

  it('keeps instruction writes queued on a server without them, and sends other edits', async () => {
    const { api } = await import('./api');
    const { CompatibilityError, useInstructionsSupport } = await import('./compatibility');
    const { result } = renderHook(useInstructionsSupport);
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({ txid: 1 }));
    await expect(api.updateProject('id', { instructions: 'Flow' })).rejects.toBeInstanceOf(
      CompatibilityError,
    );
    await expect(api.updateWorkspace('id', { instructions: null })).rejects.toBeInstanceOf(
      CompatibilityError,
    );
    expect(result.current).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(api.updateWorkspace('id', { name: 'Studio' })).resolves.toEqual({ txid: 1 });

    const { checkCompatibility } = await import('./compatibility');
    fetcher
      .mockResolvedValueOnce(json({ ...compatible, workflowInstructions: true }))
      .mockResolvedValueOnce(json({ txid: 2 }));
    await act(() => checkCompatibility(true));
    expect(result.current).toBe(true);
    await expect(api.updateProject('id', { instructions: 'Flow' })).resolves.toEqual({ txid: 2 });
    expect(JSON.parse(fetcher.mock.lastCall?.[1].body)).toEqual({ instructions: 'Flow' });
  });

  describe('on a page whose account was signed out in another tab', () => {
    /** Sends as each kind of request does, and tells what the browser was asked to send along. */
    async function sent(token: string | null) {
      auth.token = token;
      fetcher.mockImplementation(async (url: string | URL) =>
        json(String(url).endsWith('/compatibility') ? compatible : {}, 200),
      );
      const { api } = await import('./api');
      const { adminApi } = await import('./admin');
      const { serverBackups } = await import('./serverBackups');
      const { compatibleShapeFetch } = await import('./compatibility');
      const ID = '0199a0a0-0000-7000-8000-000000000102';
      await Promise.allSettled([
        api.agents(WORKSPACE),
        api.versionInfo(),
        api.oauthRequest(ID),
        api.denyOauthRequest(ID),
        adminApi.resetPassword('user'),
        serverBackups.overview(),
        compatibleShapeFetch('https://throw.example/api/shapes/projects', {
          headers: { Authorization: `Bearer ${token ?? ''}` },
        }),
      ]);
      const calls = fetcher.mock.calls.filter(([url]) => !String(url).endsWith('/compatibility'));
      expect(calls).toHaveLength(7);
      return new Set(calls.map(([, init]) => init.credentials));
    }

    it('sends no cookie, which is another account’s session', async () => {
      expect(await sent(null)).toEqual(new Set(['omit']));
    });

    it('sends cookies beside a token, as consent and a sign-in proxy need', async () => {
      expect(await sent('token')).toEqual(new Set(['same-origin']));
    });

    it('uploads no backup', async () => {
      const opened = vi.fn();
      vi.stubGlobal('XMLHttpRequest', opened);
      fetcher.mockResolvedValue(json(compatible));
      const { serverBackups } = await import('./serverBackups');
      await expect(serverBackups.upload(new Blob(), () => {})).rejects.toMatchObject({
        status: 401,
      });
      expect(opened).not.toHaveBeenCalled();
    });
  });

  it('pauses a refused shape, preserves pending writes, and resumes after sign-in', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}, 401));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { addPendingWrite, getSyncStatus, updateSyncStatus } = await import('./syncStatus');
    addPendingWrite('queued');
    const pending = compatibleShapeFetch('https://throw.example/api/shapes/projects');
    await vi.waitFor(() => expect(getSyncStatus().signedOut).toBe(true));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(getSyncStatus().pending).toBe(1);
    fetcher.mockResolvedValueOnce(rows());
    updateSyncStatus({ signedOut: false });
    expect((await pending).status).toBe(200);
    expect(getSyncStatus().pending).toBe(1);
  });

  it('ignores a refusal of a token this device has since replaced', async () => {
    auth.token = 'new';
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}, 401));
    const { compatibleFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    await compatibleFetch('https://throw.example/api/tasks', {
      headers: { Authorization: 'Bearer old' },
    });
    expect(getSyncStatus().signedOut).toBe(false);
    fetcher.mockResolvedValueOnce(json({}, 401));
    await compatibleFetch('https://throw.example/api/tasks', {
      headers: { Authorization: 'Bearer new' },
    });
    expect(getSyncStatus().signedOut).toBe(true);
  });

  it('keeps a change back while the account is held, but not what a sign-out itself asks', async () => {
    fetcher.mockImplementation(async () => json(compatible));
    const { compatibleFetch, unheldFetch } = await import('./compatibility');
    const { ChangeHeldError, holdChangesWhile } = await import('./signOutMark');
    const url = 'https://throw.example/api/projects';
    let isHeld = true;
    holdChangesWhile(() => isHeld);
    const left = () =>
      fetcher.mock.calls.flatMap(([, init]) => (init?.method ? [init.method] : []));
    await expect(compatibleFetch(url, { method: 'POST' })).rejects.toBeInstanceOf(ChangeHeldError);
    expect(left()).toEqual([]);
    expect((await compatibleFetch(url)).ok).toBe(true);
    await unheldFetch(url, { method: 'DELETE' });
    expect(left()).toEqual(['DELETE']);
    isHeld = false;
    await compatibleFetch(url, { method: 'POST' });
    expect(left()).toEqual(['DELETE', 'POST']);
  });

  it('retries a shape refused for a replaced token with the current one', async () => {
    auth.token = 'old';
    fetcher.mockResolvedValueOnce(json(compatible)).mockImplementationOnce(async () => {
      auth.token = 'new';
      return json({}, 401);
    });
    fetcher.mockResolvedValueOnce(rows());
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const response = await compatibleShapeFetch('https://throw.example/api/shapes/projects', {
      headers: { Authorization: 'Bearer old' },
    });
    expect(response.status).toBe(200);
    expect(getSyncStatus().signedOut).toBe(false);
    const sent = fetcher.mock.calls.slice(1).map(([, init]) => init.headers.get('Authorization'));
    expect(sent).toEqual(['Bearer old', 'Bearer new']);
  });

  it('aborts a refused shape while waiting for sign-in', async () => {
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(json({}, 401));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const controller = new AbortController();
    const pending = compatibleShapeFetch('https://throw.example/api/shapes/projects', {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(getSyncStatus().signedOut).toBe(true));
    controller.abort();
    await assertion;
  });

  it('says that an answer has begun to arrive before all of it is there', async () => {
    let finish = () => {};
    const body = new ReadableStream({
      start(controller) {
        finish = () => controller.close();
      },
    });
    fetcher
      .mockResolvedValueOnce(json(compatible))
      .mockResolvedValueOnce(new Response(body, { headers: { 'electric-handle': '1' } }));
    const { catchUp } = await import('./catchUp');
    const downloading = vi.spyOn(catchUp, 'downloading');
    const { compatibleShapeFetch } = await import('./compatibility');
    const arrived = vi.fn();
    const url = 'https://throw.example/api/shapes/projects';
    const pending = compatibleShapeFetch(url).then(arrived);
    await vi.waitFor(() => expect(downloading).toHaveBeenCalledWith(url));
    expect(arrived).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(arrived).toHaveBeenCalled();
  });

  describe('whether the server answers a shape', () => {
    const SHAPE = 'https://throw.example/api/shapes/projects';
    const lost = () => new TypeError('Failed to fetch');

    it('is offline while it does not, and not once it is back', async () => {
      fetcher.mockResolvedValueOnce(json(compatible)).mockRejectedValue(lost());
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      await expect(compatibleShapeFetch(SHAPE)).rejects.toThrow('Failed to fetch');
      expect(getSyncStatus().offline).toBe(true);
      await expect(compatibleShapeFetch(SHAPE)).rejects.toThrow('Failed to fetch');
      expect(getSyncStatus().offline).toBe(true);
      // The server holds a live request until there are rows, which can be long.
      let answer = (_: Response) => {};
      fetcher
        .mockReset()
        .mockResolvedValueOnce(json(compatible))
        .mockReturnValueOnce(
          new Promise((resolve) => {
            answer = resolve;
          }),
        );
      const live = compatibleShapeFetch(SHAPE);
      await vi.waitFor(() => expect(getSyncStatus().offline).toBe(false));
      answer(rows());
      expect((await live).status).toBe(200);
    });

    it('is offline when a proxy answers for a server that is down', async () => {
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockImplementation(async () => new Response('Bad gateway', { status: 502 }));
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      // Electric's client tries again.
      expect((await compatibleShapeFetch(SHAPE)).status).toBe(502);
      expect(getSyncStatus().offline).toBe(true);
    });

    it('is not offline when only the stream fails', async () => {
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockRejectedValueOnce(lost())
        .mockResolvedValueOnce(json(compatible));
      await expect(compatibleShapeFetch(SHAPE)).rejects.toThrow('Failed to fetch');
      expect(getSyncStatus().offline).toBe(false);
      fetcher
        .mockResolvedValueOnce(json({ error: 'Electric is down' }, 500))
        .mockResolvedValueOnce(json(compatible));
      expect((await compatibleShapeFetch(SHAPE)).status).toBe(500);
      expect(getSyncStatus().offline).toBe(false);
    });

    it('is not offline over a request that Electric called off', async () => {
      const controller = new AbortController();
      fetcher.mockResolvedValueOnce(json(compatible)).mockImplementation(async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      await expect(
        compatibleShapeFetch(SHAPE, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(getSyncStatus().offline).toBe(false);
    });

    it('is not offline over a check that fails after Electric called its request off', async () => {
      const controller = new AbortController();
      fetcher.mockImplementationOnce(async () => {
        controller.abort();
        return new Response('Bad gateway', { status: 502 });
      });
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      await expect(compatibleShapeFetch(SHAPE, { signal: controller.signal })).rejects.toThrow();
      expect(getSyncStatus().offline).toBe(false);
    });

    it('leaves it to a write that is waiting to say the server is back', async () => {
      fetcher.mockResolvedValueOnce(json(compatible)).mockImplementation(async () => rows());
      const { compatibleShapeFetch } = await import('./compatibility');
      const { addPendingWrite, getSyncStatus, updateSyncStatus } = await import('./syncStatus');
      // One that another tab keeps never says so here.
      addPendingWrite('theirs', { elsewhere: true });
      addPendingWrite('ours');
      updateSyncStatus({ offline: true });
      await compatibleShapeFetch(SHAPE);
      expect(getSyncStatus()).toMatchObject({ offline: true, pending: 2 });
      const { settlePendingWrite } = await import('./syncStatus');
      settlePendingWrite('ours');
      fetcher.mockResolvedValueOnce(json(compatible));
      await compatibleShapeFetch(SHAPE);
      expect(getSyncStatus()).toMatchObject({ offline: false, pending: 1 });
    });

    it('has Electric try again after an answer that is not Electric’s', async () => {
      const { FetchError } = await import('@electric-sql/client');
      const { compatibleShapeFetch } = await import('./compatibility');
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockResolvedValueOnce(new Response('<h1>Sign in to the Wi-Fi</h1>'))
        .mockResolvedValueOnce(new Response('<h1>Sign in to the Wi-Fi</h1>'));
      const { getSyncStatus } = await import('./syncStatus');
      const error = await compatibleShapeFetch(SHAPE).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      // Which it takes for final.
      expect(error).not.toBeInstanceOf(FetchError);
      expect(getSyncStatus().offline).toBe(true);
    });

    it.each([
      ['a proxy’s 403', () => new Response('Forbidden', { status: 403 })],
      ['a proxy’s 404', () => new Response('Not found', { status: 404 })],
      ['a 400', () => json({}, 400)],
      [
        'an answer cut off halfway',
        () =>
          new Response(
            new ReadableStream({
              start(body) {
                body.enqueue(new TextEncoder().encode('[{"key":'));
                body.error(new TypeError('network error'));
              },
            }),
            { headers: { 'electric-handle': '1' } },
          ),
      ],
    ])('tries again after %s, rather than end the stream', async (_, answer) => {
      vi.useFakeTimers();
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockResolvedValueOnce(answer())
        .mockImplementation(async (url: string) =>
          url.endsWith('/compatibility') ? json(compatible) : rows(),
        );
      const { compatibleShapeFetch } = await import('./compatibility');
      const { retryingShape } = await import('./shapeRetry');
      const asked = retryingShape(compatibleShapeFetch)(SHAPE);
      asked.catch(() => {});
      await vi.advanceTimersByTimeAsync(1100);
      const response = await asked;
      // Nothing is left unread, which could keep a connection busy.
      const refused: Response | undefined = await fetcher.mock.results[1]?.value;
      expect(refused?.bodyUsed).toBe(true);
      expect(response.status).toBe(200);
      expect(response.headers.get('electric-handle')).toBe('1');
      expect(await response.json()).toEqual([]);
    });

    it.each([409, 429, 500, 503])('leaves a %s to Electric', async (status) => {
      fetcher
        .mockResolvedValueOnce(json(compatible))
        .mockResolvedValueOnce(new Response('[]', { status, headers: { 'electric-handle': '2' } }))
        .mockResolvedValue(json(compatible));
      const { compatibleShapeFetch } = await import('./compatibility');
      const response = await compatibleShapeFetch(SHAPE);
      expect(response.status).toBe(status);
      expect(response.headers.get('electric-handle')).toBe('2');
    });
  });

  describe('streams that wait for the server', () => {
    const TASKS = 'https://throw.example/api/shapes/tasks';
    const PROJECTS = 'https://throw.example/api/shapes/projects';
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(1);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ['gets no answer', false, () => Promise.reject(new TypeError('Failed to fetch'))],
      ['is answered by a proxy', false, async () => new Response('Bad gateway', { status: 502 })],
      ['a write waits for', true, () => Promise.reject(new TypeError('Failed to fetch'))],
    ])(
      'try again before a held request is answered, once a server that %s is back',
      async (_, hasWrite, fail) => {
        let reachable = true;
        fetcher.mockImplementation((url: string) => {
          if (!reachable) return fail();
          // As the server holds a live request while there are no new rows.
          if (url === PROJECTS) return new Promise(() => {});
          return Promise.resolve(url.endsWith('/compatibility') ? json(compatible) : rows());
        });
        const { checkCompatibility, compatibleShapeFetch } = await import('./compatibility');
        const { retryingShape } = await import('./shapeRetry');
        const { addPendingWrite } = await import('./syncStatus');
        // The server went away while its last check still counted.
        await checkCompatibility();
        reachable = false;
        if (hasWrite) addPendingWrite('ours');
        const tasks = retryingShape(compatibleShapeFetch)(TASKS);
        // Tasks are a second into a wait of eight.
        await vi.advanceTimersByTimeAsync(8000);
        void retryingShape(compatibleShapeFetch)(PROJECTS);
        await vi.advanceTimersByTimeAsync(10);
        reachable = true;
        await vi.advanceTimersByTimeAsync(1010);
        expect((await tasks).status).toBe(200);
      },
    );

    it('are not hurried by one that syncs, while only they fail', async () => {
      fetcher.mockImplementation(async (url: string) => {
        if (url === TASKS) throw new TypeError('Failed to fetch');
        return url.endsWith('/compatibility') ? json(compatible) : rows();
      });
      const { compatibleShapeFetch } = await import('./compatibility');
      const { retryingShape } = await import('./shapeRetry');
      const controller = new AbortController();
      const stopped = expect(
        retryingShape(compatibleShapeFetch)(TASKS, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      const fetchProjects = retryingShape(compatibleShapeFetch);
      for (let second = 0; second < 14; second++) {
        await fetchProjects(PROJECTS);
        await vi.advanceTimersByTimeAsync(1000);
      }
      // At 0, 1, 3 and 7 seconds.
      expect(fetcher.mock.calls.filter(([url]) => url === TASKS)).toHaveLength(4);
      controller.abort();
      await stopped;
    });

    it('leave it to Electric when the check says when to come back', async () => {
      fetcher.mockImplementation(
        async () => new Response('{}', { status: 503, headers: { 'retry-after': '3' } }),
      );
      const { compatibleShapeFetch, heedingRetryAfter } = await import('./compatibility');
      const { projectIconsShapeFetch } = await import('./shapeFetch');
      const { getSyncStatus } = await import('./syncStatus');
      // They share one check, also with a stream that waits for a server feature.
      const answers = await Promise.all([
        heedingRetryAfter(compatibleShapeFetch)(TASKS),
        heedingRetryAfter(compatibleShapeFetch)(PROJECTS),
        heedingRetryAfter(projectIconsShapeFetch)('https://throw.example/api/shapes/project-icons'),
      ]);
      for (const answer of answers) {
        expect(answer.status).toBe(503);
        expect(answer.headers.get('retry-after')).toBe('3');
        expect(await answer.text()).toBe('');
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(getSyncStatus().offline).toBe(true);
    });
  });

  describe('says that the server is back', () => {
    const TASKS = 'https://throw.example/api/shapes/tasks';
    const PROJECTS = 'https://throw.example/api/shapes/projects';
    type Answer = () => Promise<Response>;
    const noAnswer: Answer = () => Promise.reject(new TypeError('Failed to fetch'));
    const serverError: Answer = async () => json({ error: 'No database' }, 500);
    const works: Answer = async () => rows();

    /** What answers the check and each table's requests from now on, and who hears of a return. */
    async function listen() {
      const { compatibleShapeFetch, onServerBack } = await import('./compatibility');
      const answers: Record<'check' | 'tasks' | 'projects', Answer> = {
        check: async () => json(compatible),
        tasks: works,
        projects: works,
      };
      fetcher.mockImplementation((url: string) => {
        if (url.endsWith('/compatibility')) return answers.check();
        return url.startsWith(TASKS) ? answers.tasks() : answers.projects();
      });
      const back = vi.fn();
      const stop = onServerBack(back);
      const ask = (url: string) => compatibleShapeFetch(url).catch(() => {});
      return { answers, back, stop, ask };
    }

    it('once it answers the check, though it holds the tables’ requests', async () => {
      const { answers, back, stop, ask } = await listen();
      await ask(TASKS);
      expect(back).not.toHaveBeenCalled();
      Object.assign(answers, { check: noAnswer, tasks: noAnswer, projects: noAnswer });
      for (let tries = 0; tries < 3; tries += 1) await Promise.all([ask(TASKS), ask(PROJECTS)]);
      expect(back).not.toHaveBeenCalled();

      answers.check = async () => json(compatible);
      let answer = (_: Response) => {};
      answers.tasks = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      const held = ask(TASKS);
      await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
      // Not again for each table that gets through after that.
      answer(rows());
      await held;
      answers.projects = works;
      await ask(PROJECTS);
      expect(back).toHaveBeenCalledOnce();

      stop();
      Object.assign(answers, { check: noAnswer, tasks: noAnswer });
      await ask(TASKS);
      Object.assign(answers, { check: async () => json(compatible), tasks: works });
      await ask(TASKS);
      expect(back).toHaveBeenCalledOnce();
    });

    it.each([
      ['no answer', noAnswer],
      ['an error of the server', serverError],
      ['an answer of a proxy', async () => new Response('Bad gateway', { status: 502 })],
      ['a refusal of a proxy', async () => new Response('Forbidden', { status: 403 })],
    ])('once a table gets through after %s, though the check worked', async (_, failure) => {
      const { answers, back, ask } = await listen();
      Object.assign(answers, { tasks: failure, projects: failure });
      // Each request of a table has another place in its log.
      for (let tries = 0; tries < 3; tries += 1)
        await Promise.all([ask(`${TASKS}?offset=${tries}_0`), ask(PROJECTS)]);
      expect(back).not.toHaveBeenCalled();
      Object.assign(answers, { tasks: works, projects: works });
      await Promise.all([ask(`${TASKS}?offset=3_0`), ask(PROJECTS)]);
      await ask(TASKS);
      expect(back).toHaveBeenCalledOnce();
    });

    it('once its database is back, though it holds the tables’ live requests', async () => {
      const { back } = await listen();
      const { compatibleShapeFetch } = await import('./compatibility');
      const live = `${TASKS}?cursor=7&handle=1&live=true&offset=0_1`;
      let isAway = true;
      const asked: URLSearchParams[] = [];
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return json(compatible);
        if (isAway) return json({ error: 'No database' }, 500);
        asked.push(url.searchParams);
        return url.searchParams.has('live') ? new Promise<Response>(() => {}) : rows();
      });
      await compatibleShapeFetch(live);
      await compatibleShapeFetch(live);
      expect(back).not.toHaveBeenCalled();
      isAway = false;
      const answer = compatibleShapeFetch(live);
      await vi.waitFor(() => expect(back).toHaveBeenCalledOnce());
      // Electric's client takes no answer to a live request without it.
      expect((await answer).headers.get('electric-cursor')).toBeTruthy();
      // What follows is held again, or a table would ask without end.
      void compatibleShapeFetch(live);
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(asked.map((search) => search.get('live'))).toEqual([null, 'true']);
      // From the same place in the same log.
      for (const search of asked)
        expect([search.get('handle'), search.get('offset')]).toEqual(['1', '0_1']);
      expect(back).toHaveBeenCalledOnce();
    });

    it('without asking over and over for a table whose live requests alone fail', async () => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { back } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { compatibleShapeFetch } = await import('./compatibility');
      const { retryingShape } = await import('./shapeRetry');
      const asked = { live: 0, now: 0 };
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return json(compatible);
        const isLive = url.searchParams.has('live');
        asked[isLive ? 'live' : 'now'] += 1;
        return isLive ? json({ error: 'Too many' }, 500) : rows();
      });
      const stopped = new AbortController();
      const table = retryingShape(compatibleShapeFetch);
      // As Electric's client does, which asks again after each answer.
      const stream = (async () => {
        for (;;) await table(`${TASKS}?live=true`, { signal: stopped.signal });
      })().catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      stopped.abort();
      await stream;
      random.mockRestore();
      expect(asked.now).toBe(2);
      expect(asked.live).toBeLessThan(25);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('by a table that a proxy refused while the database was away, and is not offline then', async () => {
      const { back } = await listen();
      const { compatibleShapeFetch } = await import('./compatibility');
      const { getSyncStatus } = await import('./syncStatus');
      const marked = (response: Response) => {
        response.headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION));
        return response;
      };
      let table = async () => new Response('Sign in', { status: 401 });
      const asked: boolean[] = [];
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return marked(json(compatible));
        if (url.pathname.endsWith('/get-session')) return json({ user: {} });
        const isLive = url.searchParams.has('live');
        asked.push(isLive);
        return isLive && asked.length > 1 ? new Promise<Response>(() => {}) : table();
      });
      const ask = () => compatibleShapeFetch(`${TASKS}?live=true`).catch(() => {});
      await ask();
      expect(getSyncStatus().offline).toBe(true);
      // Past the proxy now, but the server has no database.
      table = async () => marked(json({ error: 'No database' }, 500));
      await ask();
      expect(back).not.toHaveBeenCalled();
      table = async () => marked(rows());
      await ask();
      expect(back).toHaveBeenCalledOnce();
      expect(getSyncStatus().offline).toBe(false);
      void ask();
      await vi.waitFor(() => expect(asked).toEqual([true, false, false, true]));
    });

    it('again when a table that failed as the check returned gets through', async () => {
      const { answers, back, ask } = await listen();
      answers.check = noAnswer;
      await ask(TASKS);
      // The server answers before its database does.
      answers.check = async () => json(compatible);
      answers.tasks = serverError;
      await ask(TASKS);
      expect(back).toHaveBeenCalledOnce();
      answers.tasks = works;
      await ask(TASKS);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('at most every 30 seconds over tables that fail now and then, but in the end', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      for (let second = 0; second < 60; second += 1) {
        answers.tasks = second % 2 === 0 ? serverError : works;
        answers.projects = second % 2 === 0 ? works : serverError;
        await Promise.all([ask(TASKS), ask(PROJECTS)]);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(back).toHaveBeenCalledTimes(2);
      Object.assign(answers, { tasks: works, projects: works });
      await Promise.all([ask(TASKS), ask(PROJECTS)]);
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      for (let tries = 0; tries < 3; tries += 1) await Promise.all([ask(TASKS), ask(PROJECTS)]);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('once 30 seconds are over when a table was back too soon and is held since', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const comeBack = async () => {
        answers.tasks = serverError;
        await ask(TASKS);
        answers.tasks = works;
        await ask(TASKS);
      };
      await comeBack();
      await vi.advanceTimersByTimeAsync(8000);
      await comeBack();
      expect(back).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(21_000);
      expect(back).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      expect(back).toHaveBeenCalledTimes(2);

      // Not while a table is away again, be it another, or the server.
      await comeBack();
      answers.projects = serverError;
      await ask(PROJECTS);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(2);
      answers.projects = works;
      await ask(PROJECTS);
      expect(back).toHaveBeenCalledTimes(3);
      await comeBack();
      answers.check = noAnswer;
      const { checkCompatibility } = await import('./compatibility');
      await checkCompatibility(true).catch(() => {});
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('once 30 seconds are over, though the table that told of the last return is held', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const fail = async () => {
        Object.assign(answers, { tasks: serverError, projects: serverError });
        await Promise.all([ask(TASKS), ask(PROJECTS)]);
      };
      await fail();
      answers.tasks = works;
      await ask(TASKS);
      expect(back).toHaveBeenCalledOnce();
      await fail();
      await vi.advanceTimersByTimeAsync(20_000);
      // It has just been back, so it asks with `live` and hears nothing. That is no failure.
      answers.tasks = () => new Promise(() => {});
      void ask(TASKS);
      answers.projects = works;
      await ask(PROJECTS);
      expect(back).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('once its database is back after a change was blocked, as tables came and went', async () => {
      const { back } = await listen();
      const { compatibleShapeFetch } = await import('./compatibility');
      const { updateSyncStatus } = await import('./syncStatus');
      let isAway = true;
      const asked: boolean[] = [];
      fetcher.mockImplementation(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/compatibility')) return json(compatible);
        asked.push(url.searchParams.has('live'));
        return isAway ? json({ error: 'No database' }, 500) : rows();
      });
      const ask = () => compatibleShapeFetch(`${TASKS}?live=true`);
      updateSyncStatus({ blocked: { id: 'write', label: 'Task' } });
      await ask();
      isAway = false;
      await ask();
      // Nobody is told then, so there is nothing to ask at once for.
      expect(asked).toEqual([true, true]);
      expect(back).not.toHaveBeenCalled();
      isAway = true;
      updateSyncStatus({ blocked: null });
      await ask();
      isAway = false;
      await ask();
      expect(asked).toEqual([true, true, true, false]);
      expect(back).toHaveBeenCalledOnce();
    });

    it('with the changes that had left by the last of the tables that were back too soon', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { compatibleFetch, watchWritesSent } = await import('./compatibility');
      const comeBack = async (table: 'tasks' | 'projects') => {
        const url = table === 'tasks' ? TASKS : PROJECTS;
        answers[table] = serverError;
        await ask(url);
        answers[table] = works;
        await ask(url);
      };
      await comeBack('tasks');
      await comeBack('tasks');
      const sent = watchWritesSent();
      await compatibleFetch(PROJECTS, { method: 'POST' });
      await comeBack('projects');
      expect(sent.beforeBack()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(2);
      expect(sent.beforeBack()).toBe(true);
    });

    it('not again for a table’s held back return once the next change is tried', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { noteFirstTry } = await import('./compatibility');
      const comeBack = async () => {
        answers.tasks = serverError;
        await ask(TASKS);
        answers.tasks = works;
        await ask(TASKS);
      };
      await comeBack();
      await comeBack();
      noteFirstTry();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledOnce();
      await comeBack();
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('at most every 30 seconds over a check that fails now and then, but in the end', async () => {
      vi.useFakeTimers();
      const { answers, back } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { checkCompatibility } = await import('./compatibility');
      const comeAndGo = async (seconds: number) => {
        for (let second = 0; second < seconds; second += 1) {
          answers.check = second % 2 === 0 ? noAnswer : async () => json(compatible);
          await checkCompatibility(true).catch(() => {});
          await vi.advanceTimersByTimeAsync(1000);
        }
      };
      await comeAndGo(2);
      expect(back).toHaveBeenCalledOnce();
      await comeAndGo(20);
      expect(back).toHaveBeenCalledOnce();
      // The last return, which nothing else would tell of.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(2);

      // One held back is not told of while the server is away again.
      await comeAndGo(4);
      expect(back).toHaveBeenCalledTimes(3);
      await comeAndGo(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(3);
      answers.check = async () => json(compatible);
      await checkCompatibility(true);
      expect(back).toHaveBeenCalledTimes(4);
    });

    it('once, not again later, when the next change is tried while a return is held back', async () => {
      vi.useFakeTimers();
      const { answers, back } = await listen();
      const { addPendingWrite } = await import('./syncStatus');
      const { checkCompatibility, noteFirstTry } = await import('./compatibility');
      const comeBack = async () => {
        answers.check = noAnswer;
        await checkCompatibility(true).catch(() => {});
        answers.check = async () => json(compatible);
        await checkCompatibility(true);
      };
      addPendingWrite('first');
      addPendingWrite('second');
      await comeBack();
      await comeBack();
      expect(back).toHaveBeenCalledOnce();
      noteFirstTry();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledOnce();
      // Nor does it delay the next, and one too soon after that is held back again.
      await comeBack();
      expect(back).toHaveBeenCalledTimes(2);
      await comeBack();
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('never over a table that was back before the next change was tried', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { noteFirstTry } = await import('./compatibility');
      for (let times = 0; times < 2; times += 1) {
        answers.tasks = serverError;
        await ask(TASKS);
        answers.tasks = works;
        await ask(TASKS);
      }
      expect(back).toHaveBeenCalledOnce();
      answers.projects = serverError;
      await ask(PROJECTS);
      noteFirstTry();
      await ask(TASKS);
      expect(back).toHaveBeenCalledOnce();
      // One that is still away tells once it is back.
      answers.projects = works;
      await ask(PROJECTS);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('by a table that had failed, though the check’s own return is held back, and once', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      for (const times of [1, 2]) {
        Object.assign(answers, { check: noAnswer, tasks: noAnswer });
        await ask(TASKS);
        Object.assign(answers, { check: async () => json(compatible), tasks: works });
        await ask(TASKS);
        expect(back).toHaveBeenCalledTimes(times);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(2);
    });

    it('once by the check and a table whose returns were both held back', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      // The first return of each is told of at once, by the table 5 seconds before the check.
      answers.tasks = serverError;
      await ask(TASKS);
      answers.tasks = works;
      await ask(TASKS);
      await vi.advanceTimersByTimeAsync(5000);
      for (let times = 0; times < 2; times += 1) {
        Object.assign(answers, { check: noAnswer, tasks: noAnswer });
        await ask(TASKS);
        Object.assign(answers, { check: async () => json(compatible), tasks: works });
        await ask(TASKS);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(back).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(back).toHaveBeenCalledTimes(3);
      await ask(TASKS);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('once by the check for a table too, while another has yet to be answered', async () => {
      vi.useFakeTimers();
      const { answers, back, ask } = await listen();
      (await import('./syncStatus')).addPendingWrite('queued');
      const { checkCompatibility } = await import('./compatibility');
      const checkComesBack = async () => {
        answers.check = noAnswer;
        await checkCompatibility(true).catch(() => {});
        answers.check = async () => json(compatible);
        await checkCompatibility(true);
      };
      const fail = async (...urls: string[]) => {
        Object.assign(answers, { tasks: serverError, projects: serverError });
        await Promise.all(urls.map(ask));
        answers.tasks = works;
      };
      await checkComesBack();
      await vi.advanceTimersByTimeAsync(5000);
      await fail(TASKS);
      await ask(TASKS);
      expect(back).toHaveBeenCalledTimes(2);
      // Of the next returns the check's is told of first, and projects are not answered.
      await fail(TASKS, PROJECTS);
      await ask(TASKS);
      await checkComesBack();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(back).toHaveBeenCalledTimes(3);
    });

    it('never over a table that syncs while another keeps failing', async () => {
      const { answers, back, ask } = await listen();
      answers.projects = noAnswer;
      for (let tries = 0; tries < 5; tries += 1) {
        await ask(PROJECTS);
        await ask(TASKS);
      }
      expect(back).not.toHaveBeenCalled();
    });

    it('never over a request that Electric called off', async () => {
      const { answers, back, ask } = await listen();
      const { compatibleShapeFetch } = await import('./compatibility');
      const controller = new AbortController();
      answers.tasks = async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      };
      await compatibleShapeFetch(TASKS, { signal: controller.signal }).catch(() => {});
      answers.tasks = works;
      await ask(TASKS);
      expect(back).not.toHaveBeenCalled();
    });
  });

  it('coalesces bootstrap checks and declares its protocol without losing auth headers', async () => {
    fetcher.mockImplementation(async (url: string) =>
      json(url.endsWith('/compatibility') ? compatible : {}),
    );
    const { compatibleFetch } = await import('./compatibility');
    await Promise.all([
      compatibleFetch('https://throw.example/api/projects', {
        headers: { Authorization: 'Bearer token' },
      }),
      compatibleFetch('https://throw.example/api/shapes/projects'),
    ]);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).endsWith('/compatibility')),
    ).toHaveLength(1);
    const headers = fetcher.mock.calls.find(([url]) => String(url).endsWith('/projects'))?.[1]
      .headers as Headers;
    expect(headers.get(API_PROTOCOL_HEADER)).toBe(String(API_PROTOCOL_VERSION));
    expect(headers.get('Authorization')).toBe('Bearer token');
  });

  it('blocks a server that needs a newer app before sending data', async () => {
    fetcher.mockResolvedValueOnce(json(newer));
    const { compatibleFetch, CompatibilityError } = await import('./compatibility');
    await expect(
      compatibleFetch('https://throw.example/api/projects', { method: 'POST' }),
    ).rejects.toBeInstanceOf(CompatibilityError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const { getSyncStatus } = await import('./syncStatus');
    expect(getSyncStatus().incompatibility).toBe('client-too-old');
  });

  it('takes a 404 for a proxy whose server is away: sends nothing, and asks again', async () => {
    const PROJECTS = 'https://throw.example/api/projects';
    const able = { ...compatible, reminders: true };
    fetcher.mockResolvedValueOnce(json(able));
    const { checkCompatibility, compatibleFetch, CompatibilityError, remindersSupported } =
      await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    await checkCompatibility(true);
    fetcher.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    await expect(checkCompatibility(true)).rejects.not.toBeInstanceOf(CompatibilityError);
    expect(getSyncStatus().incompatibility).toBeNull();
    // What the server can do has not changed.
    expect(remindersSupported()).toBe(true);
    fetcher.mockImplementation(async (url: string) =>
      json(url.endsWith('/compatibility') ? able : {}),
    );
    expect((await compatibleFetch(PROJECTS, { method: 'POST' })).ok).toBe(true);
  });

  it('asks after a proxy’s 404 to a request whether the server is there, before the next', async () => {
    const PROJECTS = 'https://throw.example/api/projects';
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify(compatible), { headers: { [API_PROTOCOL_HEADER]: '1' } }),
    );
    const { checkCompatibility, compatibleFetch } = await import('./compatibility');
    await checkCompatibility(true);
    fetcher.mockImplementation(async () => new Response('Not found', { status: 404 }));
    // The check from before still counts, so this one is sent.
    expect((await compatibleFetch(PROJECTS, { method: 'POST' })).status).toBe(404);
    fetcher.mockClear();
    // An error like that of a lost connection, over which no change is called blocked.
    await expect(compatibleFetch(PROJECTS, { method: 'POST' })).rejects.toThrow(
      'Could not check API compatibility',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('sends nothing to a server that has yet to answer the check', async () => {
    fetcher.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    const { compatibleFetch } = await import('./compatibility');
    await expect(
      compatibleFetch('https://throw.example/api/projects', { method: 'POST' }),
    ).rejects.toThrow('Could not check API compatibility');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('detects an upgrade that races a successful bootstrap check', async () => {
    fetcher
      .mockResolvedValueOnce(json(compatible))
      .mockResolvedValueOnce(
        json({ code: 'INCOMPATIBLE_PROTOCOL', error: 'Update', protocol: newer }, 426),
      );
    const { compatibleFetch, CompatibilityError } = await import('./compatibility');
    await expect(compatibleFetch('https://throw.example/api/projects')).rejects.toBeInstanceOf(
      CompatibilityError,
    );
    const { getSyncStatus } = await import('./syncStatus');
    expect(getSyncStatus().incompatibility).toBe('client-too-old');
  });

  it('preserves pending counts and resumes a paused shape after compatibility returns', async () => {
    fetcher.mockResolvedValueOnce(json(newer));
    const { compatibleShapeFetch, checkCompatibility } = await import('./compatibility');
    const { addPendingWrite, getSyncStatus } = await import('./syncStatus');
    addPendingWrite('queued');
    const pending = compatibleShapeFetch('https://throw.example/api/shapes/projects');
    await vi.waitFor(() => expect(getSyncStatus().incompatibility).toBe('client-too-old'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getSyncStatus().pending).toBe(1);
    fetcher.mockResolvedValueOnce(json(compatible)).mockResolvedValueOnce(rows());
    await checkCompatibility(true);
    expect((await pending).status).toBe(200);
    expect(getSyncStatus().incompatibility).toBeNull();
    expect(getSyncStatus().pending).toBe(1);
  });

  it('aborts paused shapes without waiting for an update', async () => {
    fetcher.mockResolvedValueOnce(json(newer));
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const controller = new AbortController();
    const pending = compatibleShapeFetch('https://throw.example/api/shapes/projects', {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(getSyncStatus().incompatibility).toBe('client-too-old'));
    controller.abort();
    await assertion;
  });

  it.each([new Error('Offline'), json({ min: 2, max: 1 }), json({}, 503)])(
    'keeps unavailable or malformed bootstrap responses retryable',
    async (response) => {
      if (response instanceof Error) fetcher.mockRejectedValueOnce(response);
      else fetcher.mockResolvedValueOnce(response);
      const { ensureCompatible } = await import('./compatibility');
      await expect(ensureCompatible()).rejects.not.toHaveProperty('name', 'ZodError');
      fetcher.mockResolvedValueOnce(json(compatible));
      await expect(ensureCompatible()).resolves.toBeUndefined();
    },
  );
});

it('keeps ordinary task writes compatible and retries sized writes after a server upgrade', async () => {
  const { api } = await import('./api');
  const { CompatibilityError, checkCompatibility } = await import('./compatibility');
  const { getSyncStatus } = await import('./syncStatus');
  const size = { changeId: 'queued', changes: { size: { before: null, after: 3 } } } as const;
  fetcher.mockResolvedValueOnce(json(compatible));
  await expect(api.updateTask('task', size)).rejects.toBeInstanceOf(CompatibilityError);
  expect(fetcher).toHaveBeenCalledTimes(1);

  fetcher.mockResolvedValueOnce(json({ txid: null, refused: [] }));
  await api.updateTask('task', {
    changeId: 'ordinary',
    changes: { title: { before: 'Old', after: 'New' } },
  });
  expect(getSyncStatus().incompatibility).toBeNull();

  fetcher.mockResolvedValueOnce(json({ ...compatible, taskSize: true }));
  await checkCompatibility(true);
  fetcher.mockResolvedValueOnce(json({ txid: 42, refused: [] }));
  await expect(api.updateTask('task', size)).resolves.toMatchObject({ txid: 42 });
  expect(JSON.parse(fetcher.mock.lastCall?.[1].body)).toEqual(size);

  fetcher.mockResolvedValueOnce(json({}, 400)).mockResolvedValueOnce(json(compatible));
  await expect(api.updateTask('task', size)).rejects.toBeInstanceOf(CompatibilityError);
});

it('uses the live size capability when local storage is full', async () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  try {
    fetcher.mockResolvedValueOnce(json({ ...compatible, taskSize: true }));
    fetcher.mockResolvedValueOnce(json({ txid: 42, refused: [] }));
    const { api } = await import('./api');
    await expect(
      api.updateTask('task', { changeId: 'queued', changes: { size: { before: null, after: 3 } } }),
    ).resolves.toMatchObject({ txid: 42 });
    expect(setItem).toHaveBeenCalledWith('throw-task-size-support:https://throw.example', 'true');
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    setItem.mockRestore();
  }
});

it('reflects size capability changes made by another tab', async () => {
  fetcher.mockResolvedValueOnce(json(compatible));
  const { checkCompatibility, ensureTaskSizeSupport, useTaskSizeSupport } = await import(
    './compatibility'
  );
  await checkCompatibility();
  const { result } = renderHook(useTaskSizeSupport);
  expect(result.current).toBe(false);

  const key = 'throw-task-size-support:https://throw.example';
  for (const supported of [true, false]) {
    act(() => {
      localStorage.setItem(key, String(supported));
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: String(supported) }));
    });
    expect(result.current).toBe(supported);
    if (supported) await expect(ensureTaskSizeSupport()).resolves.toBeUndefined();
    else await expect(ensureTaskSizeSupport()).rejects.toThrow('Waiting for a server update');
  }
  expect(fetcher).toHaveBeenCalledTimes(1);
});
