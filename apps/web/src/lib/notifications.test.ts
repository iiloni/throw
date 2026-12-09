import { describe, expect, it } from 'vitest';
import { isOutsideApp, notificationPath, readPushMessage } from './notifications';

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
    ).toEqual({ title: 'Ship it', body: 'Before Friday', taskId: 'task-1', userId: 'user-1' });
    expect(readPushMessage(null)).toEqual({ title: 'Throw', body: '', taskId: null, userId: null });
    expect(readPushMessage({ title: 3, taskId: '' })).toMatchObject({
      title: 'Throw',
      taskId: null,
    });
  });

  it('opens a new window on the task, for its account', () => {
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
