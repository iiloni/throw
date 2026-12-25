import type { MiddlewareHandler } from 'hono';

/** How much of a refused body is read before answering anyway, and for how long. */
const MAX_DISCARDED_BYTES = 16 * 1024 * 1024;
const MAX_DISCARD_MS = 5000;

type BodyReader = ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;

/** Reads and drops the rest of a body, within the limits above unless given others. */
async function discard(
  reader: BodyReader,
  { bytes = MAX_DISCARDED_BYTES, ms = MAX_DISCARD_MS } = {},
) {
  let size = 0;
  let late = false;
  let giveUp = () => {};
  const timer = setTimeout(() => {
    late = true;
    giveUp();
  }, ms);
  try {
    while (size <= bytes && !late) {
      // A promise of its own for each read. Racing them all against one that outlives them
      // would keep every chunk in memory until the end.
      const length = await new Promise<number | null>((resolve, reject) => {
        giveUp = () => resolve(null);
        reader.read().then(({ done, value }) => resolve(done ? null : value.length), reject);
      });
      if (length === null) return;
      size += length;
    }
  } catch {
    // The client went away, so nobody reads the answer.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Holds an answer given without reading the body, such as a refusal, until the body has been
 * read, for the reason `bodyLimit` does. For requests whose handler reads it with a reader.
 */
export const discardUnread =
  (limits: () => { bytes: number; ms: number }): MiddlewareHandler =>
  async (c, next) => {
    const { body } = c.req.raw;
    await next();
    if (body && !body.locked) await discard(body.getReader(), limits());
  };

/**
 * Refuses a request body over `maxSize` with 413, as Hono's body limit does, but only once the
 * body has been read. Answered earlier, the server closes the connection while the client or a
 * proxy in front still writes to it, which then reports a broken connection (a 502) in place of
 * the 413.
 */
export function bodyLimit(maxSize: number): MiddlewareHandler {
  return async (c, next) => {
    const tooLarge = async (reader: BodyReader) => {
      await discard(reader);
      return c.json({ error: 'The request is too large' }, 413);
    };
    const { body, headers } = c.req.raw;
    if (!body) return next();
    const length = headers.get('content-length');
    if (length !== null && !headers.has('transfer-encoding'))
      return Number(length) > maxSize ? tooLarge(body.getReader()) : next();

    const reader = body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxSize) return tooLarge(reader);
      chunks.push(value);
    }
    c.req.raw = new Request(c.req.raw, {
      body: new Blob(chunks).stream(),
      duplex: 'half',
    } as RequestInit);
    return next();
  };
}
