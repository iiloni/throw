import {
  type AttachmentRefusal,
  type AttachmentWrite,
  attachmentRefusalSchema,
  type CreateAttachment,
} from '@throw/shared';
import { z } from 'zod';
import { ApiError } from './api';
import type { AttachmentStore, Upload } from './attachmentStore';
import { CompatibilityError } from './compatibility';
import { ChangeHeldError } from './signOutMark';

/**
 * Why a file still waits. It is sent by itself once that is over. `null` is nothing to tell the
 * user: its turn has not come, or the task it belongs to is not on the server yet.
 */
export type UploadDelay =
  /** The server does not answer. */
  | 'offline'
  /** The server has nowhere to keep files yet. */
  | 'no-storage'
  /** The server's disk is nearly full. */
  | 'no-space'
  /** The server failed, or something in front of it refuses the file. */
  | 'server'
  | null;

/** What stopped a file until the user retries or removes it. */
export type UploadFailure = AttachmentRefusal | 'UNREADABLE' | 'REFUSED';

export type UploadStatus =
  | { state: 'waiting'; reason: UploadDelay }
  /** `progress` is from 0 to 1. At 1 the server is still looking at the file. */
  | { state: 'uploading'; progress: number }
  | { state: 'failed'; code: UploadFailure; message: string };

/** `parent` waits for the file's task, and `failed` for the user, who may never come back to it. */
type Reason = UploadDelay | 'parent' | 'failed';
type Wait = { until: number; reason: Reason; tries: number; toRemove: boolean };

/** Where a file's task or comment is: on the server, still in the outbox, or neither for sure. */
export type ParentPlace = 'there' | 'queued' | 'unknown';

export type QueueContext = {
  store: Pick<AttachmentStore, 'uploads' | 'change' | 'file' | 'forget'>;
  send: {
    create: (body: CreateAttachment, signal: AbortSignal) => Promise<AttachmentWrite>;
    upload: (
      id: string,
      file: Blob,
      options: { signal: AbortSignal; onProgress: (sent: number) => void },
    ) => Promise<AttachmentWrite>;
    rename: (id: string, name: string, signal: AbortSignal) => Promise<unknown>;
    remove: (id: string, signal: AbortSignal) => Promise<unknown>;
  };
  /** Whether the server takes files now. `again` asks it even if it answered a moment ago. */
  takesFiles: (again?: boolean) => Promise<boolean>;
  parentOf: (upload: Upload) => Promise<ParentPlace>;
  /** Whether the task or comment of a file is gone from this page, which has all its rows. */
  isParentGone: (upload: Upload) => boolean;
  /** Whether nothing may be sent now: the account is signing out, or its changes are being counted. */
  isHeld: () => boolean;
  /** Settles once the synced rows say of a file what the server was told, or after a while. */
  whenArrived: (upload: Upload) => Promise<void>;
  /** What the store has of some upload is not what it was. */
  onChange: (forgotten?: string) => void;
  onStatus: (statuses: ReadonlyMap<string, UploadStatus>) => void;
  /** A file was dropped, since what it was attached to is gone. */
  onDropped: (upload: Upload) => void;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** How long a file whose task the server never had waits for another tab to create it. */
export const PARENT_GRACE_MS = 10 * MINUTE;
/** How often a server that takes no files is asked again. */
const STORAGE_CHECK_MS = MINUTE;

/** Longest waits. A server that answers got the whole file each time, so that is tried less. */
const LONGEST: Record<Exclude<Reason, null>, number> = {
  offline: MINUTE,
  parent: 30 * SECOND,
  'no-storage': STORAGE_CHECK_MS,
  'no-space': 10 * MINUTE,
  server: 10 * MINUTE,
  failed: 10 * MINUTE,
};
const FIRST: Record<Exclude<Reason, null>, number> = {
  offline: SECOND,
  parent: SECOND,
  'no-storage': STORAGE_CHECK_MS,
  'no-space': 30 * SECOND,
  server: 5 * SECOND,
  failed: 30 * SECOND,
};

/** Tries again by itself, after a time that grows while the reason stays the same. */
class Delayed extends Error {
  constructor(
    readonly reason: Reason,
    readonly after?: number,
  ) {
    super('Waiting');
  }
}

/** Stops until the user does something. */
class Failed extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const refusalBody = z.object({ error: z.string(), code: attachmentRefusalSchema });
function refusalOf(error: ApiError) {
  if (!error.refused) return null;
  try {
    return refusalBody.safeParse(JSON.parse(error.message)).data ?? null;
  } catch {
    return null;
  }
}

const isRefused = (error: unknown, status: number) =>
  error instanceof ApiError && error.refused && error.status === status;

/** What the server was last told of a file here, to notice when that changes. */
const tellingOf = ({ removed, renamed, name, confirmed }: Upload) =>
  JSON.stringify([removed, renamed, name, confirmed]);

/** Whether the browser can still read what it stored. */
async function isReadable(file: Blob) {
  try {
    return (await file.slice(0, 1).arrayBuffer()).byteLength === 1;
  } catch {
    return false;
  }
}

/**
 * Sends the files this device attaches, one at a time, apart from the outbox: a server without
 * room for them must not hold up other changes (ADR 0025). One tab runs it. Every step is written
 * down before it is taken and can be repeated, so whichever tab is next goes on from the store.
 */
export class UploadQueue {
  private readonly waits = new Map<string, Wait>();
  private readonly statuses = new Map<string, UploadStatus>();
  /** Files the server has all of, whose rows are on their way, by what it was told. */
  private readonly arriving = new Map<string, string>();
  private current: { id: string; toRemove: boolean; stop: AbortController } | null = null;
  private isWoken = false;
  private wakeUp = () => {};

  constructor(private readonly context: QueueContext) {}

  /** Sends what there is, and what is added, until `signal` is aborted. */
  async run(signal: AbortSignal) {
    const stop = () => {
      this.current?.stop.abort();
      this.wake();
    };
    signal.addEventListener('abort', stop, { once: true });
    while (!signal.aborted) {
      this.isWoken = false;
      if (this.context.isHeld()) {
        // Woken if the account stays (`retry`).
        await this.sleep(10 * MINUTE);
        continue;
      }
      let uploads: Upload[];
      try {
        uploads = await this.context.store.uploads();
      } catch (error) {
        // The browser may give it back.
        console.warn('The files waiting on this device could not be read', error);
        await this.sleep(30 * SECOND);
        continue;
      }
      this.forgetOthers(uploads);
      const next = uploads.find((upload) => this.isDue(upload));
      if (next) await this.attempt(next);
      else await this.sleep(this.untilNext(uploads));
    }
  }

  /** The store has changed. Stops sending a file that is no longer wanted. */
  async check() {
    this.wake();
    const { current } = this;
    if (!current || current.toRemove) return;
    const uploads = await this.context.store.uploads().catch(() => null);
    const upload = uploads?.find(({ id }) => id === current.id);
    if (uploads && (!upload || upload.removed)) current.stop.abort();
  }

  /**
   * Stops sending, as its user agreed to lose what is on its way. It is sent again if the account
   * stays after all.
   */
  hold() {
    this.current?.stop.abort();
  }

  /** Tries again now what waits for one of these reasons, and goes on if it was held. */
  retry(...reasons: Reason[]) {
    for (const [id, { reason }] of this.waits) if (reasons.includes(reason)) this.waits.delete(id);
    this.wake();
  }

  private wake() {
    this.isWoken = true;
    this.wakeUp();
  }

  private sleep(ms: number) {
    if (this.isWoken) return Promise.resolve();
    return new Promise<void>((resolve) => {
      // `setTimeout` takes no longer time than this.
      const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1));
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private isPending(upload: Upload) {
    if (this.arriving.get(upload.id) === tellingOf(upload)) return false;
    // A failed one is asked about again once its task is gone from here: only the server's answer
    // drops it.
    return upload.removed || !upload.failure || this.context.isParentGone(upload);
  }

  private isDue(upload: Upload) {
    const wait = this.waits.get(upload.id);
    if (!this.isPending(upload)) return false;
    return !wait || wait.until <= performance.now();
  }

  private untilNext(uploads: readonly Upload[]) {
    const times = uploads
      .filter((upload) => this.isPending(upload))
      .map(({ id }) => (this.waits.get(id)?.until ?? 0) - performance.now());
    // A failed one whose task goes later is noticed by the next of these looks.
    return Math.max(0, Math.min(10 * MINUTE, ...times));
  }

  private forgetOthers(uploads: readonly Upload[]) {
    const ids = new Set(uploads.map(({ id }) => id));
    for (const [id, { reason, toRemove }] of this.waits) {
      const upload = uploads.find((each) => each.id === id);
      const isRetried = reason === 'failed' && !upload?.failure;
      // Whatever kept it from being uploaded does not keep it from being removed.
      if (!upload || isRetried || upload.removed !== toRemove) this.waits.delete(id);
    }
    let changed = false;
    for (const id of this.statuses.keys())
      if (!ids.has(id)) changed = this.statuses.delete(id) || changed;
    if (changed) this.context.onStatus(this.statuses);
  }

  private setStatus(id: string, status: UploadStatus) {
    this.statuses.set(id, status);
    this.context.onStatus(this.statuses);
  }

  private async attempt(upload: Upload) {
    const stop = new AbortController();
    this.current = { id: upload.id, toRemove: upload.removed, stop };
    try {
      await this.send(upload, stop.signal);
      this.waits.delete(upload.id);
    } catch (error) {
      // Held, it has not failed: nothing says what the server makes of it.
      if (error instanceof ChangeHeldError || this.context.isHeld()) this.noLongerSent(upload.id);
      // Stopped as it was removed, or as this tab lets go of the queue.
      else if (!stop.signal.aborted) await this.failed(upload, error);
    } finally {
      this.current = null;
    }
  }

  private noLongerSent(id: string) {
    if (this.statuses.delete(id)) this.context.onStatus(this.statuses);
  }

  /** The account can begin to sign out between two requests for the same file. */
  private refuseHeld() {
    if (this.context.isHeld()) throw new ChangeHeldError();
  }

  private async send(upload: Upload, signal: AbortSignal) {
    const { store, send } = this.context;
    const { id } = upload;
    /** Notes that the server knows, unless something else was asked of the file meanwhile. */
    const confirm = (told: Upload) =>
      store.change(id, (now) =>
        tellingOf(now) === tellingOf(told) ? { ...now, confirmed: true } : now,
      );
    if (upload.removed) {
      if (upload.confirmed) return this.finish(upload);
      this.refuseHeld();
      await send.remove(id, signal).catch((error: unknown) => {
        // Such as a comment that is no longer theirs to change. Its row shows again.
        if (!(error instanceof ApiError && error.refused && error.status < 500)) throw error;
        if (error.status === 401 || error.status === 429) throw error;
      });
      const removed = await confirm(upload);
      if (removed?.confirmed) this.finish(removed);
      return;
    }
    let latest: Upload | undefined = upload;
    if (!upload.uploaded) {
      latest = await this.deliver(upload, signal);
      if (!latest) return;
    }
    if (latest.renamed && !latest.confirmed && !latest.removed) {
      this.refuseHeld();
      await send.rename(id, latest.name, signal).catch((error: unknown) => {
        if (!isRefused(error, 404)) throw error;
      });
      latest = await confirm(latest);
    }
    // Changed meanwhile, it comes up again.
    if (latest && !latest.removed && (!latest.renamed || latest.confirmed)) this.finish(latest);
  }

  /** Has the server take a file. Resolves with it, or with undefined if there is none any more. */
  private async deliver(upload: Upload, signal: AbortSignal): Promise<Upload | undefined> {
    const { context } = this;
    const { store, send } = context;
    const { id } = upload;
    if (!(await context.takesFiles())) throw new Delayed('no-storage');
    const parent = await context.parentOf(upload);
    if (parent === 'queued') throw new Delayed('parent');
    // Written down first: the server can have it though its answer never comes.
    const announced = await store.change(id, (now) =>
      now.removed
        ? now
        : { ...now, announced: true, parentSeen: now.parentSeen || parent === 'there' },
    );
    if (!announced || announced.removed) return undefined;
    const { taskId, commentId, name, mimeType, size } = announced;
    let state: AttachmentWrite['state'];
    this.refuseHeld();
    try {
      ({ state } = await send.create({ id, taskId, commentId, name, mimeType, size }, signal));
    } catch (error) {
      if (!isRefused(error, 404)) throw error;
      return this.missingParent(announced);
    }
    if (state === 'pending') {
      // Only its task was asked about, and that is still there. Its bytes would be refused again.
      if (announced.failure) throw new Failed(announced.failure.code, announced.failure.message);
      const file = await store.file(id);
      if (!file || file.size !== size || !(await isReadable(file))) {
        // Or it was removed just now.
        if ((await store.uploads()).some((now) => now.id === id && !now.removed))
          throw new Failed('UNREADABLE', 'This device can no longer read the file.');
        return undefined;
      }
      this.refuseHeld();
      this.setStatus(id, { state: 'uploading', progress: 0 });
      let hasLeft = false;
      const onProgress = (sent: number) => {
        hasLeft ||= sent > 0;
        this.setStatus(id, { state: 'uploading', progress: Math.min(1, sent / size) });
      };
      try {
        ({ state } = await send.upload(id, file, { signal, onProgress }));
      } catch (error) {
        // The server forgot it: its task went, or it was announced long ago. Announced again, it
        // is either taken or refused for good.
        if (isRefused(error, 404)) throw new Delayed('parent');
        // Cut off on its way. The connection can be fine, and something between can do that to
        // every file of this size, so it is not sent whole each minute.
        if (hasLeft && error instanceof TypeError) throw new Delayed('server');
        throw error;
      }
    }
    if (state === 'removed') {
      // On another device.
      await this.drop(id);
      return undefined;
    }
    if (state !== 'ready') throw new Delayed('server');
    const uploaded = await store.change(id, (now) => ({ ...now, uploaded: true, failure: null }));
    context.onChange();
    return uploaded;
  }

  /** The server has no task or comment for this file, or none that the user can reach. */
  private async missingParent(upload: Upload): Promise<undefined> {
    const { context } = this;
    const isNew = Math.abs(Date.now() - upload.addedAt) < PARENT_GRACE_MS;
    // Another tab may be creating it just now, straight from memory.
    if (!upload.parentSeen && isNew) throw new Delayed('parent');
    // It still shows here, as after the server went back to a backup. The file may be the user's
    // only copy, so it stays until its task has gone from here too.
    if (!context.isParentGone(upload)) throw new Delayed('server');
    await this.drop(upload.id);
    context.onDropped(upload);
  }

  private async drop(id: string) {
    await this.context.store.forget(id);
    this.context.onChange(id);
  }

  /** Forgets that a file was to be sent once its row says so, so that it never leaves the screen. */
  private finish(upload: Upload) {
    const { id } = upload;
    const { context, arriving } = this;
    const telling = tellingOf(upload);
    arriving.set(id, telling);
    void context
      .whenArrived(upload)
      .then(() => context.store.change(id, (now) => (tellingOf(now) === telling ? null : now)))
      .then(() => context.onChange())
      .catch((error: unknown) => console.warn('A finished upload could not be forgotten', error))
      .finally(() => {
        if (arriving.get(id) === telling) arriving.delete(id);
        this.wake();
      });
  }

  private async failed(upload: Upload, error: unknown) {
    const outcome = await this.outcomeOf(error);
    const { id } = upload;
    if (outcome instanceof Failed) {
      const failure = { code: outcome.code, message: outcome.message };
      await this.context.store.change(id, (now) => ({ ...now, failure })).catch(() => {});
      this.statuses.delete(id);
      this.waitFor(upload, 'failed');
      this.context.onStatus(this.statuses);
      this.context.onChange();
      return;
    }
    const { reason, after } = outcome;
    this.waitFor(upload, reason, after);
    this.setStatus(id, {
      state: 'waiting',
      reason: reason === 'parent' || reason === 'failed' ? null : reason,
    });
  }

  private waitFor({ id, removed }: Upload, reason: Reason, after?: number) {
    const last = this.waits.get(id);
    const tries = last?.reason === reason ? last.tries + 1 : 0;
    const kind = reason ?? 'offline';
    const time = after ?? Math.min(LONGEST[kind], FIRST[kind] * 2 ** tries);
    this.waits.set(id, { until: performance.now() + time, reason, tries, toRemove: removed });
  }

  /** Sorts what went wrong into what passes by itself and what does not. */
  private async outcomeOf(error: unknown): Promise<Delayed | Failed> {
    if (error instanceof Delayed || error instanceof Failed) return error;
    if (error instanceof CompatibilityError) return new Delayed(null, MINUTE);
    if (!(error instanceof ApiError)) {
      // An answer that is not Throw's, such as a sign-in page's. `fetch` rejects without one.
      return new Delayed(error instanceof z.ZodError ? 'server' : 'offline');
    }
    const refusal = refusalOf(error);
    switch (refusal?.code) {
      case 'NO_STORAGE':
        await this.context.takesFiles(true).catch(() => {});
        return new Delayed('no-storage');
      case 'NO_SPACE':
        return new Delayed('no-space');
      // Cut short on its way.
      case 'SIZE_MISMATCH':
        return new Delayed('server');
      case 'TOO_LARGE':
      case 'QUOTA_FULL':
      case 'TYPE_REFUSED':
        return new Failed(refusal.code, refusal.error);
    }
    const { status, retryAfter } = error;
    if (status === 401) return new Delayed(null, MINUTE);
    if (status >= 500 || status === 408 || status === 429)
      return new Delayed('server', retryAfter === undefined ? undefined : retryAfter * SECOND);
    if (error.refused) return new Failed('REFUSED', 'The server turned it down.');
    // A proxy's own limit. The file will not get smaller, and each try would send all of it.
    if (status === 413)
      return new Failed(
        'TOO_LARGE',
        'Something between this device and your server refuses files of this size.',
      );
    return new Delayed('server');
  }
}
