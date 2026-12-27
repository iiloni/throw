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
type SyncParams = { commit: (...args: never[]) => true | Promise<void>; metadata?: Metadata };
/** A persisted collection's sync, which returns how to stop it and to read more rows. */
type Start = (params: Parameters<SyncConfig<object, string | number>['sync']>[0]) => SyncConfigRes;
type Synced = { id?: string; sync: { sync: (params: SyncParams) => unknown } };

/** How long a write waits for the device's database, which needs no connection. */
const START_MS = 5000;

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
    this.hydrated = new Promise((resolve, reject) => {
      this.setHydrated = (hydrated) => void Promise.resolve(hydrated).then(resolve, reject);
    });
    this.hydrated.catch(() => {});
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

  watch(params: SyncParams): SyncParams {
    const { metadata, commit } = params;
    this.position = logPosition(metadata?.collection.get(RESUME_KEY));
    this.from = this.position;
    this.setStarted();
    const hydrated = Promise.resolve(metadata?.row.whenHydrated?.());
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
            set: (key, value) => {
              metadata.collection.set(key, value);
              const next = key === RESUME_KEY ? logPosition(value) : null;
              if (!next) return;
              this.position = next;
              advanced = true;
            },
          },
        },
      }),
      commit: (...args) => {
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
   */
  fetchFor(collectionId: string, fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    let caughtUp = false;
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
      caughtUp ||= url.searchParams.get('live') === 'true';
      if (caughtUp) {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        await settledOrAborted(this.of(collectionId).hydrated, signal);
      }
      const response = await fetch(input, init);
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
