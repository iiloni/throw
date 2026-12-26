import { z } from 'zod';

/**
 * The device's files of one account (ADR 0025), in an IndexedDB database of their own: the ones
 * waiting to be uploaded, and copies to show without a connection. Bytes never go through the
 * outbox or SQLite.
 */

/** Why a file will not be uploaded until the user does something. */
const failureSchema = z.object({ code: z.string(), message: z.string() });

/**
 * A file this device attaches, until the server has it and its row has arrived. Later builds may
 * only add fields, with defaults: a file can wait through an update of the app. `looseObject` keeps
 * those of a newer build that an older one does not know.
 */
const uploadSchema = z.looseObject({
  id: z.string(),
  workspaceId: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  commentId: z.string().nullable(),
  userId: z.string().nullable(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number(),
  addedAt: z.number(),
  /** The server may know of it. Set before the first request, whose answer can be lost. */
  announced: z.boolean().default(false),
  /** The server had its task and comment once, so a 404 means that they are gone. */
  parentSeen: z.boolean().default(false),
  /** The server has every byte. The row is still on its way here. */
  uploaded: z.boolean().default(false),
  /** Renamed since it was announced. */
  renamed: z.boolean().default(false),
  /** To be removed from the server. Its bytes are gone from here. */
  removed: z.boolean().default(false),
  /** The server was told of the last rename or removal. The row does not say so yet. */
  confirmed: z.boolean().default(false),
  failure: failureSchema.nullable().default(null),
});
export type Upload = z.infer<typeof uploadSchema>;

type StoredFile = { key: string; blob: Blob };

const databaseName = (userId: string) => `throw-files-${userId}`;
const UPLOADS = 'uploads';
const FILES = 'files';

const originalKey = (id: string) => id;
const previewKey = (id: string) => `${id}:preview`;
const idOf = (key: IDBValidKey) => String(key).split(':')[0] ?? '';

/** Files on their way into the store, which a page must not leave before they are in it. */
const storing = new Set<Promise<unknown>>();

/** Settles once every file picked so far is on the device, or could not be kept. */
export async function filesStored() {
  while (storing.size > 0) await Promise.allSettled(storing);
}

type Stores = { uploads: IDBObjectStore; files: IDBObjectStore };

export class AttachmentStore {
  private database: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly userId: string,
    /** True once the account is leaving this device: its store may be deleted, and must stay so. */
    private readonly isLeaving: () => boolean,
  ) {}

  private open() {
    this.database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName(this.userId), 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(UPLOADS, { keyPath: 'id' });
        request.result.createObjectStore(FILES, { keyPath: 'key' });
      };
      request.onsuccess = () => {
        const database = request.result;
        const forget = () => {
          this.database = null;
        };
        // Signing out in another tab deletes the store, which an open connection would hold up.
        database.onversionchange = () => {
          database.close();
          forget();
        };
        database.onclose = forget;
        resolve(database);
      };
      request.onerror = () => reject(request.error);
    }).catch((error: unknown) => {
      this.database = null;
      throw error;
    });
    return this.database;
  }

  /** Runs `work` in one transaction, and resolves with what it returned once that is stored. */
  private async run<T>(
    mode: IDBTransactionMode,
    work: (stores: Stores) => { result: T },
    durability: IDBTransactionDurability = 'default',
  ): Promise<T> {
    const begin = async () => {
      // Each time: the sign-out may be why the last connection was closed.
      if (this.isLeaving()) throw new Error('This account is signing out.');
      return (await this.open()).transaction([UPLOADS, FILES], mode, { durability });
    };
    const transaction = await begin().catch((error: unknown) => {
      if (this.isLeaving()) throw error;
      // A connection the browser has closed.
      this.database = null;
      return begin();
    });
    return new Promise<T>((resolve, reject) => {
      const answer = work({
        uploads: transaction.objectStore(UPLOADS),
        files: transaction.objectStore(FILES),
      });
      transaction.oncomplete = () => resolve(answer.result);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('The files on this device could not be changed.'));
    });
  }

  /** Every file on its way, in the order they were added. */
  async uploads(): Promise<Upload[]> {
    const rows = await this.run<unknown[]>('readonly', ({ uploads }) => uploads.getAll());
    return rows
      .flatMap((row) => {
        // One that this build cannot read stays for one that can (`sweep` spares it too).
        const parsed = uploadSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /**
   * Keeps a new file and what is to be done with it, both or neither. One that is on its way
   * already stays as it is. Copies of files that the server has make room for it if the browser
   * gives no more.
   */
  add(upload: Upload, blob: Blob) {
    const put = () =>
      this.run(
        'readwrite',
        ({ uploads, files }) => {
          const there = uploads.getKey(upload.id);
          there.onsuccess = () => {
            if (there.result !== undefined) return;
            uploads.put(upload);
            files.put({ key: originalKey(upload.id), blob } satisfies StoredFile);
          };
          return { result: undefined };
        },
        // Until the server has it, this can be the only copy.
        'strict',
      );
    const stored = put().catch(async (error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error;
      await this.sweep(() => false);
      return put();
    });
    storing.add(stored);
    const settled = () => void storing.delete(stored);
    stored.then(settled, settled);
    return stored;
  }

  /**
   * Changes an upload as `change` says, in one step whatever other tabs do: null forgets it and
   * leaves its copies. Resolves with what it is now, or undefined if there is none.
   */
  change(id: string, change: (upload: Upload) => Upload | null): Promise<Upload | undefined> {
    return this.run('readwrite', ({ uploads }) => {
      const answer: { result: Upload | undefined } = { result: undefined };
      const read = uploads.get(id);
      read.onsuccess = () => {
        const parsed = uploadSchema.safeParse(read.result);
        if (!parsed.success) return;
        const next = change(parsed.data);
        if (next) uploads.put(next);
        else uploads.delete(id);
        answer.result = next ?? undefined;
      };
      return answer;
    });
  }

  /**
   * Cancels an upload and deletes its bytes. One the server may know of stays, to be removed there
   * too. Resolves with whether there was one.
   */
  cancel(id: string): Promise<boolean> {
    return this.run('readwrite', ({ uploads, files }) => {
      const answer = { result: false };
      const read = uploads.get(id);
      read.onsuccess = () => {
        const parsed = uploadSchema.safeParse(read.result);
        if (!parsed.success) return;
        answer.result = true;
        if (parsed.data.announced) uploads.put({ ...parsed.data, removed: true, confirmed: false });
        else uploads.delete(id);
        files.delete(originalKey(id));
        files.delete(previewKey(id));
      };
      return answer;
    });
  }

  /** Has an upload that was already finished here taken up again, to be renamed or removed. */
  resume(upload: Upload) {
    return this.run('readwrite', ({ uploads }) => {
      uploads.put(upload);
      return { result: undefined };
    });
  }

  /** Forgets a file, and that it was to be uploaded. */
  forget(id: string) {
    return this.run('readwrite', ({ uploads, files }) => {
      uploads.delete(id);
      files.delete(originalKey(id));
      files.delete(previewKey(id));
      return { result: undefined };
    });
  }

  async file(id: string, preview = false): Promise<Blob | null> {
    const stored = await this.run<StoredFile | undefined>('readonly', ({ files }) =>
      files.get(preview ? previewKey(id) : originalKey(id)),
    );
    return stored?.blob instanceof Blob ? stored.blob : null;
  }

  /** Keeps a preview the server made, to show offline. */
  keepPreview(id: string, blob: Blob) {
    return this.run('readwrite', ({ files }) => {
      files.put({ key: previewKey(id), blob } satisfies StoredFile);
      return { result: undefined };
    });
  }

  /**
   * Deletes the copies of files that `isUsed` does not know and that are not to be uploaded.
   * Resolves with the ids of those that went.
   */
  sweep(isUsed: (id: string) => boolean): Promise<string[]> {
    return this.run('readwrite', ({ uploads, files }) => {
      const gone = new Set<string>();
      const waiting = uploads.getAllKeys();
      waiting.onsuccess = () => {
        const kept = new Set(waiting.result.map(String));
        const stored = files.getAllKeys();
        stored.onsuccess = () => {
          for (const key of stored.result) {
            const id = idOf(key);
            if (kept.has(id) || isUsed(id)) continue;
            files.delete(key);
            gone.add(id);
          }
        };
      };
      return {
        get result() {
          return [...gone];
        },
      };
    });
  }
}

/** Deletes the files kept on this device for an account, which need not be the one in use. */
export function deleteFiles(userId: string) {
  // As with the outbox, finishes once other tabs close their connections to it.
  indexedDB.deleteDatabase(databaseName(userId));
}

/**
 * The files of an account that have something the server does not know yet: the file, a new
 * name or its removal. Read without making a store for an account that has none. Rejects when that cannot be read, which is not the same as none.
 */
export function waitingFileIds(userId: string): Promise<string[]> {
  if (typeof indexedDB === 'undefined') return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName(userId));
    let missing = false;
    request.onupgradeneeded = (event) => {
      missing = event.oldVersion === 0;
      request.transaction?.abort();
    };
    request.onerror = () => (missing ? resolve([]) : reject(request.error));
    request.onsuccess = () => {
      const database = request.result;
      try {
        const rows = database.transaction(UPLOADS).objectStore(UPLOADS).getAll();
        rows.onsuccess = () =>
          resolve(
            rows.result.flatMap((row: Partial<Upload> | null, index) => {
              const waits =
                row?.removed || (row?.uploaded && row.renamed) ? !row.confirmed : !row?.uploaded;
              return waits ? [row?.id ?? String(index)] : [];
            }),
          );
        rows.onerror = () => reject(rows.error);
      } catch (error) {
        reject(error);
      } finally {
        // Closing lets the read finish.
        database.close();
      }
    };
  });
}
