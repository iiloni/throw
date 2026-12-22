import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryCaches } from '@/test/cacheStorage';
import {
  isOutsideApp,
  notificationIconUrl,
  notificationPath,
  readPushMessage,
  rememberedNotificationIcon,
  rememberNotificationIcon,
} from './notifications';

afterEach(() => vi.unstubAllGlobals());

describe('reminder notifications', () => {
  it('reads a push message, and still shows something for one it cannot read', () => {
    expect(
      readPushMessage({
        type: 'reminder',
        taskId: 'task-1',
        title: 'Ship it',
        body: 'Before Friday',
        userId: 'user-1',
      }),
    ).toEqual({
      title: 'Ship it',
      body: 'Before Friday',
      taskId: 'task-1',
      userId: 'user-1',
      commentId: null,
      tag: 'task-1',
    });
    expect(readPushMessage(null)).toEqual({
      title: 'Throw',
      body: '',
      taskId: null,
      userId: null,
      commentId: null,
      tag: 'throw',
    });
    expect(readPushMessage({ title: 3, taskId: '' })).toMatchObject({
      title: 'Throw',
      taskId: null,
    });
  });

  it('reads an activity push apart, under its reader’s tag for the task', () => {
    const activity = {
      type: 'activity',
      taskId: 'task-1',
      title: 'THR-42 · Ship it',
      body: 'Orchestrator mentioned you',
      userId: 'user-1',
      workspaceId: 'w',
      projectId: 'p',
      taskKey: 'THR-42',
      notificationKind: 'mention',
      commentId: 'comment-1',
      tag: 'throw-activity:user-1:task-1',
    };
    expect(readPushMessage(activity)).toEqual({
      title: 'THR-42 · Ship it',
      body: 'Orchestrator mentioned you',
      taskId: 'task-1',
      userId: 'user-1',
      commentId: 'comment-1',
      tag: 'throw-activity:user-1:task-1',
    });
    // A reminder never takes a comment or a tag of its own; a malformed tag falls back.
    expect(readPushMessage({ ...activity, type: 'reminder' })).toMatchObject({
      commentId: null,
      tag: 'task-1',
    });
    expect(readPushMessage({ ...activity, tag: 'task-2' }).tag).toBe('task-1');
    expect(
      readPushMessage({ ...activity, taskId: null, tag: 'throw-activity:user-1:more' }),
    ).toMatchObject({ taskId: null, tag: 'throw-activity:user-1:more' });
  });

  it('opens a new window on the task, for its account', () => {
    expect(notificationPath('task-1', 'user-1', 'comment-1')).toBe(
      '/?reminder=task-1&account=user-1&comment=comment-1',
    );
    expect(notificationPath('task-1', 'user-1', null)).toBe('/?reminder=task-1&account=user-1');
    expect(notificationPath('task-1', 'user-1')).toBe('/?reminder=task-1&account=user-1');
    expect(notificationPath('task-1', null)).toBe('/?reminder=task-1');
    expect(notificationPath(null, 'user-1')).toBe('/');
  });

  it('tells the app from sign-in, setup and consent pages', () => {
    for (const path of ['/login', '/u/2/login', '/setup', '/oauth/consent'])
      expect(isOutsideApp(path)).toBe(true);
    for (const path of ['/', '/w/1/p/2', '/u/2/w/1', '/settings/notifications'])
      expect(isOutsideApp(path)).toBe(false);
  });
});

describe('reminder notification icons', () => {
  // As vite-plugin-pwa lists them: relative to the worker, every channel's artwork in one build.
  const precached = [
    'apple-touch-icon.png',
    'dev/pwa-192x192.png',
    'dev/pwa-512x512.png',
    'preview/pwa-192x192.png',
    'pwa-192x192.png',
    'pwa-512x512.png',
  ];

  it("show the chosen icon's artwork, so a preview build can wear Stable's", () => {
    expect(notificationIconUrl(precached, 'stable', 'preview')).toBe('pwa-192x192.png');
    expect(notificationIconUrl(precached, 'preview', 'preview')).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(precached, 'preview', 'dev')).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(precached, 'dev', 'dev')).toBe('dev/pwa-192x192.png');
  });

  it("keep the build's own icon with no choice, or one the build may not wear", () => {
    expect(notificationIconUrl(precached, null, 'preview')).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(precached, null, 'stable')).toBe('pwa-192x192.png');
    expect(notificationIconUrl(precached, 'dev', 'preview')).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(precached, 'preview', 'stable')).toBe('pwa-192x192.png');
  });

  it("fall back to the build's own artwork when the chosen one is not precached", () => {
    const stableMissing = precached.filter((url) => url !== 'pwa-192x192.png');
    expect(notificationIconUrl(stableMissing, 'stable', 'preview')).toBe('preview/pwa-192x192.png');
    expect(notificationIconUrl(['/preview/pwa-192x192.png'], null, 'preview')).toBe(
      '/preview/pwa-192x192.png',
    );
    expect(notificationIconUrl([], 'stable', 'preview')).toBeUndefined();
  });

  it('reach the service worker through the Cache API', async () => {
    const { caches, stores } = memoryCaches();
    vi.stubGlobal('caches', caches);
    expect(await rememberedNotificationIcon()).toBeNull();
    await rememberNotificationIcon('preview');
    expect(await rememberedNotificationIcon()).toBe('preview');
    await rememberNotificationIcon('stable');
    expect(await rememberedNotificationIcon()).toBe('stable');
    for (const store of stores.values()) for (const key of store.keys()) store.set(key, 'nonsense');
    expect(await rememberedNotificationIcon()).toBeNull();
  });

  it('leave the build icon where the Cache API is missing', async () => {
    vi.stubGlobal('caches', undefined);
    await expect(rememberNotificationIcon('stable')).resolves.toBeUndefined();
    expect(await rememberedNotificationIcon()).toBeNull();
  });
});
