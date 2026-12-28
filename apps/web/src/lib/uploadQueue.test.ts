import type { AttachmentWrite } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import type { Upload } from './attachmentStore';
import { CompatibilityError } from './compatibility';
import { ChangeHeldError } from './signOutMark';
import { PARENT_GRACE_MS, type QueueContext, UploadQueue, type UploadStatus } from './uploadQueue';

const file = (id: string, changes: Partial<Upload> = {}): Upload => ({
  id,
  workspaceId: 'workspace',
  projectId: 'project',
  taskId: 'task',
  commentId: null,
  userId: 'user',
  name: `${id}.png`,
  mimeType: 'image/png',
  size: 3,
  addedAt: Date.now(),
  announced: false,
  parentSeen: false,
  uploaded: false,
  renamed: false,
  removed: false,
  confirmed: false,
  failure: null,
  ...changes,
});

/** Throw's own refusal, as the server words it. */
const refused = (status: number, code?: string) =>
  new ApiError(status, JSON.stringify({ error: `Refused ${code}`, code }), false, undefined, true);
const offline = () => new TypeError('Failed to fetch');
const state = (value: AttachmentWrite['state']): AttachmentWrite => ({ txid: 1, state: value });

/** The device's store, which outlives the tab that runs a queue. */
let kept: Map<string, Upload>;
let bytes: Map<string, Blob>;
let statuses: Record<string, UploadStatus>;
let takes: boolean;
let place: 'there' | 'queued' | 'unknown';
let gone: boolean;
/** Whether the account is signing out, or its changes are being counted for that. */
let held: boolean;
/** Settled by a test, or at once. */
let arrived: Promise<void>;
let stop: AbortController;
let context: QueueContext;
const create = vi.fn<QueueContext['send']['create']>();
const upload = vi.fn<QueueContext['send']['upload']>();
const rename = vi.fn<QueueContext['send']['rename']>();
const remove = vi.fn<QueueContext['send']['remove']>();
const dropped = vi.fn();

function add(...uploads: Upload[]) {
  for (const each of uploads) {
    kept.set(each.id, each);
    bytes.set(each.id, new Blob(['abc']));
  }
}

function start() {
  stop = new AbortController();
  const queue = new UploadQueue(context);
  void queue.run(stop.signal);
  return queue;
}

/** Lets everything that waits for no timer happen. */
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const ids = (mock: typeof upload | typeof remove) => mock.mock.calls.map(([id]) => id);

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map();
  bytes = new Map();
  statuses = {};
  takes = true;
  place = 'there';
  gone = false;
  held = false;
  arrived = Promise.resolve();
  create.mockReset().mockResolvedValue(state('pending'));
  upload.mockReset().mockResolvedValue(state('ready'));
  rename.mockReset().mockResolvedValue({ txid: 1 });
  remove.mockReset().mockResolvedValue({ txid: 1 });
  dropped.mockReset();
  context = {
    store: {
      uploads: async () => [...kept.values()],
      change: async (id, change) => {
        const now = kept.get(id);
        if (!now) return undefined;
        const next = change(now);
        if (next) kept.set(id, next);
        else kept.delete(id);
        return next ?? undefined;
      },
      file: async (id) => bytes.get(id) ?? null,
      forget: async (id) => {
        kept.delete(id);
        bytes.delete(id);
      },
    },
    send: { create, upload, rename, remove },
    takesFiles: async () => takes,
    parentOf: async () => place,
    isParentGone: () => gone,
    isHeld: () => held,
    whenArrived: () => arrived,
    onChange: () => {},
    onStatus: (next) => {
      statuses = Object.fromEntries(next);
    },
    onDropped: dropped,
  };
});
afterEach(() => {
  stop.abort();
  vi.useRealTimers();
});

describe('sending', () => {
  it('announces a file, sends it and keeps its copy', async () => {
    add(file('a'));
    start();
    await settle();
    expect(create).toHaveBeenCalledWith(
      {
        id: 'a',
        taskId: 'task',
        commentId: null,
        name: 'a.png',
        mimeType: 'image/png',
        size: 3,
      },
      expect.any(AbortSignal),
    );
    expect(ids(upload)).toEqual(['a']);
    expect(kept.size).toBe(0);
    expect(bytes.has('a')).toBe(true);
  });

  it('goes on after a tab that closed, whatever the server had by then', async () => {
    add(
      file('announced', { announced: true }),
      file('sent', { announced: true }),
      file('done', { announced: true, uploaded: true }),
    );
    create.mockImplementation(async ({ id }) => state(id === 'sent' ? 'ready' : 'pending'));
    start();
    await settle();
    expect(ids(upload)).toEqual(['announced']);
    expect(create.mock.calls.map(([{ id }]) => id)).toEqual(['announced', 'sent']);
    expect(kept.size).toBe(0);
  });

  it('writes down that the server may know of a file before it tells it', async () => {
    add(file('a'));
    create.mockImplementation(async () => {
      expect(kept.get('a')?.announced).toBe(true);
      throw offline();
    });
    start();
    await settle();
    expect(create).toHaveBeenCalledOnce();
  });

  it('says how much has left', async () => {
    add(file('a'));
    upload.mockImplementation((_, __, { onProgress }) => {
      onProgress(1.5);
      return new Promise(() => {});
    });
    start();
    await settle();
    expect(statuses.a).toEqual({ state: 'uploading', progress: 0.5 });
  });

  it('keeps an upload until its row is here', async () => {
    let arrive = () => {};
    arrived = new Promise((resolve) => {
      arrive = resolve;
    });
    add(file('a'), file('b'));
    start();
    await settle();
    // The next is not held up by it.
    expect(ids(upload)).toEqual(['a', 'b']);
    expect([...kept.values()].map(({ uploaded }) => uploaded)).toEqual([true, true]);
    arrive();
    await settle();
    expect(kept.size).toBe(0);
  });
});

describe('waiting', () => {
  it('tries again after a lost connection, and at once when it returns', async () => {
    add(file('a'));
    upload.mockRejectedValue(offline());
    const queue = start();
    await settle();
    expect(statuses.a).toEqual({ state: 'waiting', reason: 'offline' });
    await settle(1000);
    expect(upload).toHaveBeenCalledTimes(2);
    await settle(1999);
    expect(upload).toHaveBeenCalledTimes(2);
    upload.mockResolvedValue(state('ready'));
    queue.retry('offline');
    await settle();
    expect(kept.size).toBe(0);
  });

  it('sends nothing to a server without storage, until it has some', async () => {
    add(file('a'));
    takes = false;
    start();
    await settle(5 * 60_000);
    expect(create).not.toHaveBeenCalled();
    expect(statuses.a).toEqual({ state: 'waiting', reason: 'no-storage' });
    takes = true;
    await settle(60_000);
    expect(kept.size).toBe(0);
  });

  it.each([
    ['NO_SPACE', 507, 'no-space'],
    ['NO_STORAGE', 503, 'no-storage'],
  ])(
    'keeps a file the server has no place for (%s) and sends the others',
    async (code, status, reason) => {
      add(file('a'), file('b'));
      create.mockImplementation(async ({ id }) => {
        if (id === 'a') throw refused(status, code);
        return state('pending');
      });
      start();
      await settle();
      expect(statuses.a).toEqual({ state: 'waiting', reason });
      expect(ids(upload)).toEqual(['b']);
      create.mockResolvedValue(state('pending'));
      await settle(10 * 60_000);
      expect(ids(upload)).toEqual(['b', 'a']);
    },
  );

  it('waits for a compatible server', async () => {
    add(file('a'));
    create.mockRejectedValueOnce(new CompatibilityError('server-too-old'));
    start();
    await settle();
    expect(statuses.a).toEqual({ state: 'waiting', reason: null });
    await settle(60_000);
    expect(kept.size).toBe(0);
  });

  it('does not send a whole file every minute to something that turns it away', async () => {
    add(file('a'));
    // A proxy's page: not Throw's answer.
    upload.mockRejectedValue(new ApiError(403, '<html>'));
    start();
    await settle(60 * 60_000);
    expect(upload.mock.calls.length).toBeLessThan(15);
    expect(kept.has('a')).toBe(true);
    expect(statuses.a).toEqual({ state: 'waiting', reason: 'server' });
  });

  it('does not send a whole file every minute over a connection that cuts it off', async () => {
    add(file('a'));
    upload.mockImplementation(async (_, __, { onProgress }) => {
      onProgress(2);
      throw offline();
    });
    start();
    await settle(60 * 60_000);
    expect(upload.mock.calls.length).toBeLessThan(15);
    expect(kept.has('a')).toBe(true);
  });
});

describe('failing', () => {
  it.each(['TOO_LARGE', 'QUOTA_FULL', 'TYPE_REFUSED'])(
    'stops at %s, with the server’s reason, until the user tries again',
    async (code) => {
      add(file('a'), file('b'));
      create.mockImplementation(async ({ id }) => {
        if (id === 'a') throw refused(413, code);
        return state('pending');
      });
      const queue = start();
      await settle(60 * 60_000);
      expect(create).toHaveBeenCalledTimes(2);
      expect(kept.get('a')?.failure).toEqual({ code, message: `Refused ${code}` });
      expect(bytes.has('a')).toBe(true);
      create.mockResolvedValue(state('pending'));
      kept.set('a', { ...kept.get('a')!, failure: null });
      await queue.check();
      await settle();
      expect(kept.size).toBe(0);
    },
  );

  it('stops at a proxy’s limit on size', async () => {
    add(file('a'));
    upload.mockRejectedValue(new ApiError(413, '<html>'));
    start();
    await settle(60 * 60_000);
    expect(upload).toHaveBeenCalledOnce();
    expect(kept.get('a')?.failure?.code).toBe('TOO_LARGE');
  });

  it('says when the device lost the bytes', async () => {
    add(file('a'));
    bytes.clear();
    start();
    await settle();
    expect(upload).not.toHaveBeenCalled();
    expect(kept.get('a')?.failure?.code).toBe('UNREADABLE');
  });
});

describe('a file whose task', () => {
  it('is still in the outbox waits for it', async () => {
    add(file('a'));
    place = 'queued';
    const queue = start();
    await settle(5000);
    expect(create).not.toHaveBeenCalled();
    expect(statuses.a).toEqual({ state: 'waiting', reason: null });
    place = 'there';
    queue.retry('parent');
    await settle();
    expect(kept.size).toBe(0);
  });

  it('may be on its way from another tab gets time to arrive', async () => {
    add(file('a'));
    place = 'unknown';
    gone = true;
    create.mockRejectedValue(refused(404));
    start();
    await settle(PARENT_GRACE_MS - 60_000);
    expect(kept.has('a')).toBe(true);
    await settle(2 * 60_000);
    expect(kept.has('a')).toBe(false);
    expect(dropped).toHaveBeenCalledOnce();
  });

  it('is gone goes with it', async () => {
    add(file('a', { announced: true, parentSeen: true }));
    gone = true;
    create.mockRejectedValue(refused(404));
    start();
    await settle();
    expect(kept.size + bytes.size).toBe(0);
    expect(dropped).toHaveBeenCalledOnce();
  });

  it('still shows here is kept, though the server does not have it', async () => {
    add(file('a', { parentSeen: true }));
    create.mockRejectedValue(refused(404));
    start();
    await settle(60 * 60_000);
    expect(bytes.has('a')).toBe(true);
    gone = true;
    await settle(10 * 60_000);
    expect(bytes.has('a')).toBe(false);
  });

  it('goes while the file is sent is announced again, which says so', async () => {
    add(file('a'));
    create.mockResolvedValueOnce(state('pending')).mockRejectedValue(refused(404));
    upload.mockRejectedValue(refused(404));
    gone = true;
    start();
    await settle(1000);
    expect(create).toHaveBeenCalledTimes(2);
    expect(kept.size).toBe(0);
  });

  it('goes after the file was refused takes it along, by the server’s word alone', async () => {
    add(file('a', { parentSeen: true, failure: { code: 'TOO_LARGE', message: '' } }));
    start();
    await settle(60_000);
    expect(create).not.toHaveBeenCalled();
    gone = true;
    create.mockRejectedValueOnce(offline());
    await settle(10 * 60_000);
    expect(create).toHaveBeenCalled();
    create.mockRejectedValue(refused(404));
    await settle(60_000);
    expect(kept.size).toBe(0);
  });
});

it('does not send a refused file again to ask about its task', async () => {
  const failure = { code: 'TOO_LARGE', message: 'Too large' };
  add(file('a', { announced: true, failure }));
  gone = true;
  start();
  await settle(60 * 60_000);
  expect(create).toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  expect(kept.get('a')?.failure).toEqual(failure);
});

describe('changes meanwhile', () => {
  it('stops an upload that is removed, and removes it from the server', async () => {
    add(file('a'), file('b'));
    upload.mockImplementationOnce(
      (_, __, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const queue = start();
    await settle();
    kept.set('a', { ...kept.get('a')!, removed: true });
    bytes.delete('a');
    await queue.check();
    await settle();
    expect(ids(remove)).toEqual(['a']);
    expect(ids(upload)).toEqual(['a', 'b']);
    expect(kept.size).toBe(0);
    expect(statuses).toEqual({});
  });

  it('does not stop a removal for being one', async () => {
    add(file('a', { announced: true, removed: true }));
    let finish = () => {};
    let signal: AbortSignal | undefined;
    remove.mockImplementation((_, given) => {
      signal = given;
      return new Promise((resolve) => {
        finish = () => resolve({ txid: 1 });
      });
    });
    const queue = start();
    await settle();
    await queue.check();
    expect(signal?.aborted).toBe(false);
    finish();
    await settle();
    expect(kept.size).toBe(0);
  });

  it('removes a file at once that was waiting for room', async () => {
    add(file('a'));
    create.mockRejectedValue(refused(507, 'NO_SPACE'));
    const queue = start();
    await settle();
    kept.set('a', { ...kept.get('a')!, removed: true });
    await queue.check();
    await settle();
    expect(ids(remove)).toEqual(['a']);
  });

  it('tries a removal again until the server has it', async () => {
    add(file('a', { announced: true, removed: true }));
    remove.mockRejectedValueOnce(offline()).mockRejectedValueOnce(new ApiError(502, ''));
    start();
    await settle(60_000);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(kept.size).toBe(0);
  });

  it('drops the copy of a file that was removed on another device', async () => {
    add(file('a', { announced: true }));
    create.mockResolvedValue(state('removed'));
    start();
    await settle();
    expect(kept.size + bytes.size).toBe(0);
    expect(dropped).not.toHaveBeenCalled();
  });

  it('sends a new name after the file that it was announced with', async () => {
    add(file('a'));
    upload.mockImplementation(async () => {
      kept.set('a', { ...kept.get('a')!, name: 'new.png', renamed: true });
      return state('ready');
    });
    start();
    await settle();
    expect(rename).toHaveBeenCalledExactlyOnceWith('a', 'new.png', expect.any(AbortSignal));
    expect(kept.size).toBe(0);
  });

  it('keeps a new name until its row has it, and sends the next one', async () => {
    arrived = new Promise(() => {});
    add(file('a', { announced: true, uploaded: true, renamed: true, name: 'b.png' }));
    const queue = start();
    await settle(60_000);
    expect(kept.get('a')).toMatchObject({ name: 'b.png', renamed: true, confirmed: true });
    kept.set('a', { ...kept.get('a')!, name: 'a.png', confirmed: false });
    await queue.check();
    await settle();
    expect(rename.mock.calls.map(([, name]) => name)).toEqual(['b.png', 'a.png']);
  });

  it('does not tell the server twice after a restart', async () => {
    add(
      file('a', { announced: true, uploaded: true, renamed: true, confirmed: true }),
      file('b', { announced: true, removed: true, confirmed: true }),
    );
    start();
    await settle();
    expect(rename).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(kept.size).toBe(0);
  });

  it('takes up a finished upload that is removed before its row is here', async () => {
    arrived = new Promise(() => {});
    add(file('a'));
    const queue = start();
    await settle();
    expect(kept.get('a')?.uploaded).toBe(true);
    kept.set('a', { ...kept.get('a')!, removed: true });
    await queue.check();
    await settle();
    expect(ids(remove)).toEqual(['a']);
  });
});

it('stops as the tab lets go of the queue, and the next one goes on', async () => {
  add(file('a'));
  let given: AbortSignal | undefined;
  upload.mockImplementationOnce((_, __, { signal }) => {
    given = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  start();
  await settle();
  stop.abort();
  await settle();
  expect(given?.aborted).toBe(true);
  expect(kept.get('a')).toMatchObject({ announced: true, failure: null });
  start();
  await settle();
  expect(kept.size).toBe(0);
});

describe('while the account is signing out', () => {
  it('sends nothing, and all of it at once if the account stays', async () => {
    held = true;
    add(file('a'), file('b', { announced: true, removed: true }));
    const queue = start();
    await settle(60 * 60_000);
    expect(create).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    held = false;
    queue.retry();
    await settle();
    expect(ids(upload)).toEqual(['a']);
    expect(ids(remove)).toEqual(['b']);
  });

  it('does not send a file that was only announced by then', async () => {
    add(file('a'));
    create.mockImplementationOnce(async () => {
      held = true;
      return state('pending');
    });
    const queue = start();
    await settle(60_000);
    expect(create).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    held = false;
    queue.retry();
    await settle();
    expect(ids(upload)).toEqual(['a']);
  });

  it('stops the one on its way, and does not count that as a failed try', async () => {
    add(file('a'));
    // As far apart as tries get.
    upload.mockRejectedValue(refused(500));
    const queue = start();
    await settle(60 * 60_000);
    let signal: AbortSignal | undefined;
    upload.mockReset().mockImplementationOnce(
      (_, __, options) =>
        new Promise((_, reject) => {
          signal = options.signal;
          signal.addEventListener('abort', () => reject(options.signal.reason));
        }),
    );
    while (!signal) await settle(1000);
    held = true;
    queue.hold();
    await settle();
    expect(signal.aborted).toBe(true);
    // It does not say that it is still being sent.
    expect(statuses.a).toBeUndefined();
    await settle(60 * 60_000);
    expect(upload).toHaveBeenCalledOnce();
    upload.mockResolvedValue(state('ready'));
    held = false;
    queue.retry();
    await settle();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(kept.size).toBe(0);
  });

  it('tries one again at once that was held as it was about to leave', async () => {
    add(file('a'));
    create.mockImplementationOnce(async () => {
      held = true;
      throw new ChangeHeldError();
    });
    const queue = start();
    await settle(500);
    expect(statuses.a).toBeUndefined();
    held = false;
    queue.retry();
    await settle();
    expect(ids(upload)).toEqual(['a']);
  });
});
