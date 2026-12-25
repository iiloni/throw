import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bodyLimit, discardUnread } from './bodyLimit';

const app = new Hono()
  .use(bodyLimit(8))
  .post('/', async (c) => c.json({ body: await c.req.text() }));

/** A body sent in pieces, and how many of them were read. */
function pieces(...texts: string[]) {
  const read = { count: 0, done: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const text = texts[read.count];
        if (text === undefined) {
          read.done = true;
          controller.close();
        } else {
          read.count++;
          controller.enqueue(new TextEncoder().encode(text));
        }
      },
    },
    { highWaterMark: 0 },
  );
  return { read, body };
}

const post = (body: RequestInit['body'], headers: Record<string, string> = {}) =>
  app.request('/', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);

describe('bodyLimit', () => {
  afterEach(() => vi.useRealTimers());

  it('passes a body up to the limit on, however it is sent', async () => {
    for (const response of [
      await post('12345678', { 'content-length': '8' }),
      await post(pieces('1234', '5678').body, { 'transfer-encoding': 'chunked' }),
    ]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ body: '12345678' });
    }
  });

  it.each([
    ['declared', { 'content-length': '12' }],
    ['chunked', { 'transfer-encoding': 'chunked' }],
  ])('reads a %s body over the limit to its end before refusing it', async (_, headers) => {
    const { read, body } = pieces('1234', '5678', '9', '012');
    const response = await post(body, headers as unknown as Record<string, string>);
    expect(response.status).toBe(413);
    expect(read).toEqual({ count: 4, done: true });
  });

  it('refuses without waiting for a body that never ends', async () => {
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
    });
    const response = await post(endless, { 'transfer-encoding': 'chunked' });
    expect(response.status).toBe(413);
  });

  it('refuses a body that stalls over the limit after five seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(16)),
    });
    let status: number | undefined;
    const answered = Promise.resolve(post(stalled, { 'transfer-encoding': 'chunked' })).then(
      (response) => {
        status = response.status;
      },
    );
    // Not `vi.waitUntil`, which moves the clock on as it waits.
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(4999);
    expect(status).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await answered;
    expect(status).toBe(413);
  });
});

describe('discardUnread', () => {
  const refusing = (limits: { bytes: number; ms: number }) =>
    new Hono().use(discardUnread(() => limits)).put('/', (c) => c.json({ error: 'No' }, 401));
  const put = (to: Hono, body: ReadableStream) =>
    to.request('/', { method: 'PUT', body, duplex: 'half' } as RequestInit);

  it('drops what it reads as it goes, however large the body', async () => {
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const chunks: WeakRef<Uint8Array>[] = [];
    let held = Number.NaN;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (chunks.length === 100) {
            // What a turn of the event loop kept alive is free by the next.
            await new Promise((resolve) => setTimeout(resolve, 10));
            collect();
            held = chunks.filter((chunk) => chunk.deref()).length;
            return controller.close();
          }
          await new Promise((resolve) => setImmediate(resolve));
          const chunk = new Uint8Array(1024);
          chunks.push(new WeakRef(chunk));
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    const response = await put(refusing({ bytes: 1024 * 1024, ms: 60_000 }), body);
    expect(response.status).toBe(401);
    expect(held).toBeLessThan(5);
  });

  it('answers anyway once a body takes too long or is too large', async () => {
    const never = new ReadableStream({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 });
    expect((await put(refusing({ bytes: 1024, ms: 50 }), never)).status).toBe(401);
    const { read, body } = pieces('1234', '5678', '9', '0');
    expect((await put(refusing({ bytes: 5, ms: 60_000 }), body)).status).toBe(401);
    expect(read).toEqual({ count: 2, done: false });
  });
});
