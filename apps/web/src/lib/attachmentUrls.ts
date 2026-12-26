import type { Attachment } from '@throw/shared';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import type { AttachmentStore } from './attachmentStore';
import { getServerUrl } from './serverUrl';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';

/** What an `<img>`, a `<video>` or a download can be given for a file. */
type Shown = Pick<Attachment, 'id' | 'kind' | 'status' | 'hasPreview'>;

/** `preview` is a small picture, for an `<img>`. `original` is the file itself. */
export type AttachmentVariant = 'preview' | 'original';

/** Links work for an hour. A new one is asked for before that, so that a video can still play. */
const LINK_MARGIN_MS = 15 * 60 * 1000;
/** The most one request can ask links for. */
const LINKS_AT_ONCE = 100;

/**
 * Finds something to show for a file: the device's copy, the preview, or a link to the original.
 * Copies have addresses that last until the page goes or the file does.
 */
export class AttachmentUrls {
  private readonly copies = new Map<string, string>();
  private readonly links = new Map<string, { url: string; until: number }>();
  private readonly finding = new Map<string, Promise<string | null>>();
  private asked: Map<string, PromiseWithResolver<string | null>> | null = null;

  constructor(private readonly store: Pick<AttachmentStore, 'file' | 'keepPreview'>) {}

  /** The address, or null when there is none now. Rejects when the server cannot be asked. */
  find(file: Shown, variant: AttachmentVariant): Promise<string | null> {
    const key = `${file.id}:${variant}:${file.status}:${file.hasPreview}`;
    const running = this.finding.get(key);
    if (running) return running;
    const found = (variant === 'preview' ? this.preview(file) : this.original(file)).finally(() =>
      this.finding.delete(key),
    );
    this.finding.set(key, found);
    return found;
  }

  /** What `find` would answer without waiting for anything. */
  known({ id, kind }: Shown, variant: AttachmentVariant): string | null {
    const original = this.copies.get(id);
    if (variant === 'original') return original ?? this.link(id);
    return this.copies.get(`${id}:preview`) ?? (kind === 'image' ? (original ?? null) : null);
  }

  /** A link to the original on the server, for what cannot read this device's copy. */
  async serverLink({ id, status }: Pick<Shown, 'id' | 'status'>) {
    return status === 'ready' ? this.linkTo(id) : null;
  }

  /** Gives up the addresses of a file whose copies are gone. */
  forget(id: string) {
    for (const key of [id, `${id}:preview`]) {
      const url = this.copies.get(key);
      if (url) URL.revokeObjectURL(url);
      this.copies.delete(key);
    }
    this.links.delete(id);
  }

  /** Has the next one ask for a new link, as when a player could not read this one. */
  forgetLink(id: string) {
    this.links.delete(id);
  }

  private async preview(file: Shown) {
    const { id } = file;
    const kept = await this.copy(id, true);
    if (kept) return kept;
    // Picked here, an image shows before the server has made a preview of it.
    if (file.kind === 'image') {
      const original = await this.copy(id);
      if (original) return original;
    }
    if (!file.hasPreview) return null;
    const link = await this.linkTo(id);
    if (!link) return null;
    const response = await fetch(`${link}&preview=true`, { credentials: 'omit' });
    if (!response.ok) throw new Error('The preview could not be read');
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error('The preview could not be read');
    // It shows all the same on a device that has no room for it.
    await this.store.keepPreview(id, blob).catch(() => {});
    return this.addressOf(`${id}:preview`, blob);
  }

  private async original(file: Shown) {
    const kept = await this.copy(file.id);
    if (kept || file.status !== 'ready') return kept;
    return this.linkTo(file.id);
  }

  private async copy(id: string, preview = false) {
    const key = preview ? `${id}:preview` : id;
    const known = this.copies.get(key);
    if (known) return known;
    // A device that cannot read its copies still shows the server's.
    const blob = await this.store.file(id, preview).catch(() => null);
    return blob && this.addressOf(key, blob);
  }

  private addressOf(key: string, blob: Blob) {
    const known = this.copies.get(key);
    if (known) return known;
    const url = URL.createObjectURL(blob);
    this.copies.set(key, url);
    return url;
  }

  private link(id: string) {
    const link = this.links.get(id);
    return link && link.until > Date.now() ? link.url : null;
  }

  /** A link to a file. Those asked for together, as by a grid, go in one request. */
  private linkTo(id: string): Promise<string | null> {
    const known = this.link(id);
    if (known) return Promise.resolve(known);
    if (!this.asked) {
      this.asked = new Map();
      setTimeout(() => {
        const asked = [...(this.asked ?? [])];
        this.asked = null;
        for (let start = 0; start < asked.length; start += LINKS_AT_ONCE)
          void this.ask(new Map(asked.slice(start, start + LINKS_AT_ONCE)));
      });
    }
    const waiting = this.asked.get(id) ?? withResolver<string | null>();
    this.asked.set(id, waiting);
    return waiting.promise;
  }

  private async ask(asked: ReadonlyMap<string, PromiseWithResolver<string | null>>) {
    try {
      const { links, expiresAt } = await api.attachmentLinks([...asked.keys()]);
      const until = Date.parse(expiresAt) - LINK_MARGIN_MS;
      for (const { id, path } of links) this.links.set(id, { url: getServerUrl() + path, until });
      const paths = new Map(links.map(({ id, path }) => [id, getServerUrl() + path]));
      for (const [id, { resolve }] of asked) resolve(paths.get(id) ?? null);
    } catch (error) {
      for (const { reject } of asked.values()) reject(error);
    }
  }
}

type PromiseWithResolver<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function withResolver<T>(): PromiseWithResolver<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

export type AttachmentSource = {
  /** For `src`, or null while there is none. */
  url: string | null;
  /** `unavailable`: it needs the server, which does not answer, or there is nothing to show. */
  state: 'loading' | 'ready' | 'unavailable';
  /** Looks again, with a new link: for when the element could not load `url`. */
  retry: () => void;
};

/** `AttachmentUrls.find` for a component. It looks again when the file changes or a connection returns. */
export function useSource(
  urls: AttachmentUrls | null,
  file: Shown,
  variant: AttachmentVariant,
): AttachmentSource {
  const { id, kind, status, hasPreview } = file;
  const [found, setFound] = useState<{ key: string; url: string | null }>();
  const [attempt, setAttempt] = useState(0);
  const key = `${id}:${variant}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each attempt looks again.
  useEffect(() => {
    if (!urls) return;
    let isCurrent = true;
    let isMissing = false;
    const look = () =>
      urls.find({ id, kind, status, hasPreview }, variant).then(
        (url) => {
          if (isCurrent) setFound({ key, url });
        },
        () => {
          if (!isCurrent) return;
          isMissing = true;
          setFound({ key, url: null });
        },
      );
    const again = () => {
      if (!isMissing) return;
      isMissing = false;
      void look();
    };
    void look();
    window.addEventListener('online', again);
    // A server that was away comes back without that event.
    let wasOffline = getSyncStatus().offline;
    const stop = subscribeToSyncStatus(() => {
      const { offline } = getSyncStatus();
      if (wasOffline && !offline) again();
      wasOffline = offline;
    });
    return () => {
      isCurrent = false;
      window.removeEventListener('online', again);
      stop();
    };
  }, [urls, key, id, kind, status, hasPreview, variant, attempt]);
  const retry = useCallback(() => {
    urls?.forgetLink(id);
    setAttempt((count) => count + 1);
  }, [urls, id]);
  const own = found?.key === key ? found : undefined;
  // One that is playing keeps the address it began with.
  const url = own?.url ?? urls?.known(file, variant) ?? null;
  return { url, state: url ? 'ready' : own || !urls ? 'unavailable' : 'loading', retry };
}
