import type { SyncConfig, SyncConfigRes } from '@tanstack/react-db';
import { z } from 'zod';

/** How far along Electric's log of a shape some rows are. The log is in the order of commits. */
export const logPositionSchema = z.object({ handle: z.string(), offset: z.string() });
export type LogPosition = z.infer<typeof logPositionSchema>;

export const RESUME_KEY = 'electric:resume';

/** What Electric's collection keeps to go on from, which is saved with the rows. */
export const resumeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('resume'),
    handle: z.string(),
    offset: z.string(),
    requiresTagState: z.boolean().optional(),
    /** Set by builds that never pass over rows that moved out (`mayHoldMovedOut`). */
    movesHeard: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('reset'),
    /** Where the rows are that a page starts with, if it has any (`saveInOrder`). */
    savedAt: logPositionSchema.optional(),
  }),
]);

export function resumeState(metadata: readonly { key: string; value?: unknown }[] = []) {
  const state = metadata.find(({ key }) => key === RESUME_KEY);
  return resumeSchema.safeParse(state?.value).data;
}

/**
 * Whether the rows saved with this can include some that have moved out: they had tags, and a build
 * that could pass over that saved them. Then only a snapshot tells.
 */
export const mayHoldMovedOut = (resume?: z.infer<typeof resumeSchema>) =>
  resume?.kind === 'resume' && resume.requiresTagState !== false && !resume.movesHeard;

/** The position a resume state names, or null when it names none. */
export function logPosition(state: unknown): LogPosition | null {
  const resume = resumeSchema.safeParse(state).data;
  if (resume?.kind === 'reset') return resume.savedAt ?? null;
  return resume ? { handle: resume.handle, offset: resume.offset } : null;
}

/** Whether Electric's log offset `a` is past `b`. They look like `26800584_4` or `0_inf`. */
export function isPast(a: string, b: string) {
  const parts = (offset: string) => offset.split('_').map((n) => (n === 'inf' ? Infinity : +n));
  const [tx = 0, op = 0] = parts(a);
  const [otherTx = 0, otherOp = 0] = parts(b);
  return tx > otherTx || (tx === otherTx && op > otherOp);
}

type Metadata = {
  row: { whenHydrated?: () => Promise<void> };
  collection: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
};
type SyncParams = {
  begin?: (...args: never[]) => void;
  commit: (...args: never[]) => true | Promise<void>;
  truncate?: () => void;
  markError?: (error?: unknown) => void;
  metadata?: Metadata;
};
/** A persisted collection's sync, which returns how to stop it and to read more rows. */
type Start = (params: Parameters<SyncConfig<object, string | number>['sync']>[0]) => SyncConfigRes;
type Synced = { id?: string; sync: { sync: (params: SyncParams) => unknown } };

/**
 * Rows leave a shape because what its filter's subquery finds has changed, as when the user leaves a
 * workspace. It names the filter's values ("tags") and not the rows. Quotes in a row's own text are
 * escaped, so this never matches those.
 */
const MOVED_OUT = /"event":\s*"move-out"/;

/** How long a write waits for the device's database, which needs no connection. */
const START_MS = 5000;

const signalOf = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  init?.signal ?? (input instanceof Request ? input.signal : undefined);

/** What this page knows of one collection's stream. */
class Stream {
  /** The furthest it has read, or where the device's rows were when it began. */
  position: LogPosition | null = null;
  /** Where the device's rows were when it last began. Null if it had none, and read a snapshot. */
  from: LogPosition | null = null;
  /** Settles when the device's rows are in the collection, since it last started. */
  hydrated: Promise<void>;
  /** Has the collection start again, for when the device's rows cannot be read. */
  startOver = () => {};
  /**
   * It went on from the device's rows, without the tags that Electric gave them: those are not saved.
   * Only rows that move out need them, and then it takes a snapshot instead (`takeSnapshot`).
   */
  resumed = false;
  /** It went on from the device's rows, but another log took over, which it reads from the start. */
  readsAll = false;
  /** Counts the times its collection has begun or ended to sync, to tell what an earlier one left. */
  starts = 0;
  private snapshotNext = false;
  /** Drops the rows that its collection has begun to commit, if there are any. */
  private dropUncommitted: (() => void) | null = null;
  private readonly started: Promise<void>;
  private setStarted = () => {};
  private waiting: Promise<void> | null = null;
  private setHydrated: (hydrated: Promise<void> | undefined) => void = () => {};
  private last: true | Promise<void> = true;
  /** What the collection itself said to its last commit, and how many it has had. */
  private application: true | Promise<void> = true;
  private applications = 0;
  private applied: true | Promise<void> = true;
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.started = new Promise((resolve) => {
      this.setStarted = resolve;
    });
    this.hydrated = this.nextHydrated();
  }

  /** Settles as the rows of the next start do. */
  private nextHydrated() {
    const next = new Promise<void>((resolve, reject) => {
      this.setHydrated = (hydrated) => void Promise.resolve(hydrated).then(resolve, reject);
    });
    next.catch(() => {});
    return next;
  }

  /**
   * The position, once the device has said where its rows are. The outbox can be faster, and what
   * it sends then would not know its place. Null when that takes too long, which only the first to
   * ask waits for.
   */
  async positionNow() {
    this.waiting ??= Promise.race([
      this.started,
      new Promise<void>((resolve) => setTimeout(resolve, START_MS)),
    ]);
    await this.waiting;
    return this.position;
  }

  /** Settles once all that has streamed so far is on screen and its saving was tried. */
  async saved() {
    await this.last;
  }

  /**
   * Settles once all that has streamed so far is on screen, whether or not it is saved yet. Of what
   * streamed while the device's rows were still being read, only once it is saved too.
   */
  async shown() {
    try {
      await this.applied;
    } catch {
      // It never will be.
    }
  }

  /** Notes when the collection takes the rows, which saving them comes after. */
  noteApplied<T extends Pick<SyncParams, 'commit'>>(params: T): T {
    return {
      ...params,
      commit: (...args: never[]) => {
        this.application = params.commit(...args);
        this.applications += 1;
        return this.application;
      },
    };
  }

  /** Calls back each time the stream has caught up, in the same task. */
  onCaughtUp(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Has the collection start again with all rows from the server, in place of the device's. */
  takeSnapshot() {
    // At once, as the next start may have to wait for the device.
    this.resumed = false;
    this.snapshotNext = true;
    // The device may still be reading. Its rows are thrown away then, though that read ends as if they
    // were in, so whoever waits for them waits for those of the next start.
    this.starts += 1;
    this.hydrated = this.nextHydrated();
    // Of an answer in several parts, those before this one. They would stay uncommitted for good, and
    // have their rows count as syncing.
    this.dropUncommitted?.();
    this.startOver();
  }

  watch(params: SyncParams): SyncParams {
    const { metadata, commit } = params;
    this.starts += 1;
    this.dropUncommitted = null;
    const found = metadata?.collection.get(RESUME_KEY);
    const resume = resumeSchema.safeParse(found).data;
    const hasTags = resume?.kind === 'resume' && resume.requiresTagState !== false;
    const fromSnapshot = this.snapshotNext || mayHoldMovedOut(resume);
    this.snapshotNext = false;
    this.readsAll = false;
    this.resumed = !fromSnapshot && resume?.kind === 'resume';
    this.position = logPosition(found);
    this.from = this.position;
    this.setStarted();
    const { starts } = this;
    const hydrated = Promise.resolve(metadata?.row.whenHydrated?.()).then(() =>
      this.starts === starts ? undefined : this.hydrated,
    );
    this.setHydrated(hydrated);
    this.hydrated = hydrated;
    hydrated.catch(() => {});
    let advanced = false;
    return {
      ...params,
      ...(metadata && {
        metadata: {
          ...metadata,
          collection: {
            ...metadata.collection,
            // Electric's collection takes a snapshot on every start of rows that had tags.
            get: (key) => {
              if (key !== RESUME_KEY) return metadata.collection.get(key);
              if (fromSnapshot) return undefined;
              return this.resumed ? { ...(found as object), requiresTagState: false } : found;
            },
            set: (key, value) => {
              // It knows of no tags if nothing has changed since. A build that does not look for rows
              // that move out must still take its snapshot.
              const isPlace = resumeState([{ key, value }])?.kind === 'resume';
              metadata.collection.set(
                key,
                isPlace
                  ? {
                      ...(value as object),
                      movesHeard: true,
                      ...(this.resumed && hasTags && { requiresTagState: true }),
                    }
                  : value,
              );
              const next = key === RESUME_KEY ? logPosition(value) : null;
              if (!next) return;
              this.position = next;
              advanced = true;
            },
          },
        },
      }),
      ...(params.begin && {
        begin: (...args) => {
          params.begin?.(...args);
          this.dropUncommitted = () => {
            this.dropUncommitted = null;
            // As Electric's collection does it. TypeScript cannot see that a signal is what it takes.
            (commit as (signal: AbortSignal) => unknown)(AbortSignal.abort());
          };
        },
      }),
      ...(params.truncate && {
        truncate: () => {
          // Every row now comes from the server, with its tags.
          this.resumed = false;
          params.truncate?.();
        },
      }),
      ...(params.markError && {
        markError: (error) => {
          if (!this.resumed) return params.markError?.(error);
          // Mostly, the log changes a row that the device does not have. The collection would stay as it
          // is, so whatever ended the stream, all rows from the server are worth a try.
          console.warn('Sync starts over with all rows from the server', error);
          this.resumed = false;
          // Once Electric's collection is done with the answer that said so.
          queueMicrotask(() => this.takeSnapshot());
        },
      }),
      commit: (...args) => {
        this.dropUncommitted = null;
        const before = this.applications;
        const committed = commit(...args);
        this.last = committed;
        // Until the device's rows are in, it is made later, and settles after its saving.
        this.applied = this.applications > before ? this.application : committed;
        if (advanced) {
          advanced = false;
          // Electric's collection says which transactions these were right after it commits them.
          queueMicrotask(() => {
            for (const listener of [...this.listeners]) listener();
          });
        }
        return committed;
      },
    };
  }
}

/** Follows where each collection's stream is in its log. */
export class ShapeLogs {
  private readonly streams = new Map<string, Stream>();

  of(collectionId: string) {
    let stream = this.streams.get(collectionId);
    if (!stream) {
      stream = new Stream();
      this.streams.set(collectionId, stream);
    }
    return stream;
  }

  /**
   * The fetch of a collection's stream. Electric's collection holds back what streams until the
   * device's rows are in it, and then saves all of it under the last offset it has read. So once a
   * stream has caught up it asks for no more until those rows are there: otherwise the first of
   * two saves would claim the rows of the second.
   *
   * It also reads the answers of a stream that went on from the device's rows for any that have moved
   * out, which its collection could not find, and notices when the log is read from its start again.
   */
  fetchFor(collectionId: string, fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    let caughtUp = false;
    /** The start of the collection in which its stream last asked for what came after a place. */
    let wentOnIn: number | null = null;
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
      caughtUp ||= url.searchParams.get('live') === 'true';
      if (caughtUp) {
        await settledOrAborted(this.of(collectionId).hydrated, signalOf(input, init));
      }
      const stream = this.of(collectionId);
      if (url.searchParams.get('offset') !== '-1') wentOnIn = stream.starts;
      else if (wentOnIn !== stream.starts) {
        // Electric's collection did not go on from the saved place, as after the server has moved, and
        // drops the device's rows by itself.
        stream.resumed = false;
      } else if (stream.resumed && !stream.readsAll) {
        // When Electric's client hears that the server no longer has the log (409), it has the collection
        // drop its rows, and marks its next request. The status alone does not tell: the client also asks
        // ahead, and can pass over that answer.
        if (!url.searchParams.has('cache-buster')) {
          // It gave up on the place it had by itself, and does not tell the collection. The device's rows
          // would stay among those of the log, also the ones that are no longer in it. If the request was
          // called off, as when a tab is hidden, it is made again once the stream goes on.
          if (!signalOf(input, init)?.aborted) stream.takeSnapshot();
          throw new Error('The log is read from its start');
        }
        // It already takes all rows. An old event in there must not start it over. What came before can
        // still have to, as that may wait for the device's rows, so it counts as resumed until then.
        stream.readsAll = true;
      }
      const { starts } = stream;
      const response = await fetch(input, init);
      if (stream.resumed && !stream.readsAll && response.ok) {
        const body = await response.text();
        // Electric asks for the next part of an answer ahead of time, and does not call that off. So this
        // can be the late answer of a stream that has ended, which nobody reads.
        if (stream.resumed && stream.starts === starts && MOVED_OUT.test(body)) {
          // One that was called off is not, as when a tab is hidden, but Electric could still take it and
          // go on from after it. Refused, it is asked for again once the stream goes on.
          if (!signalOf(input, init)?.aborted) stream.takeSnapshot();
          throw new Error('Rows have moved out of the shape');
        }
        caughtUp ||= response.headers.has('electric-up-to-date');
        return new Response(body || null, response);
      }
      caughtUp ||= response.headers.has('electric-up-to-date');
      return response;
    };
  }

  /**
   * Lets a collection that persists start over (`Stream.startOver`). Where the device's rows cannot
   * be read its adapter then gives it none, so that it takes all of them from the server.
   */
  startingOver(collectionId: string, start: Start): Start {
    return (params) => {
      const stream = this.of(collectionId);
      const noted = stream.noteApplied(params);
      let running = start(noted);
      stream.startOver = () => {
        running.cleanup?.();
        running = start(noted);
      };
      return {
        ...running,
        loadSubset: (options) => running.loadSubset?.(options) ?? true,
        unloadSubset: (options) => running.unloadSubset?.(options),
        cleanup: () => {
          stream.startOver = () => {};
          running.cleanup?.();
        },
      };
    };
  }

  /** Adds this to an Electric collection's options, before they are made to persist. */
  follow<T extends object>(options: T): T {
    const { id, sync } = options as Synced;
    if (!id) return options;
    const stream = this.of(id);
    return {
      ...options,
      sync: { ...sync, sync: (params: SyncParams) => sync.sync(stream.watch(params)) },
    };
  }
}

/** Waits for the promise, whichever way it ends, but no longer than the signal lets it. */
function settledOrAborted(promise: Promise<void>, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    const settle = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    promise.then(settle, settle);
  });
}
