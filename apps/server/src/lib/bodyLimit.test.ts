import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bodyLimit } from './bodyLimit';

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
