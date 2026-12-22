import { describe, expect, it, vi } from 'vitest';
import { fetchShape, openInTurn } from './shapes';

describe('openInTurn', () => {
  it('runs calls with the same key one at a time, in order, past a failure', async () => {
    const events: string[] = [];
    const open = (name: string, fails = false) =>
      openInTurn('user/tasks', async () => {
        events.push(`${name} starts`);
        await Promise.resolve();
        events.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([open('a'), open('b', true), open('c')]);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(events).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
  });

  it('does not hold one key back for another', async () => {
    let release = () => {};
    const held = openInTurn(
      'user/tasks',
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    expect(await openInTurn('user/projects', async () => 'open')).toBe('open');
    release();
    await held;
  });
});

describe('fetchShape', () => {
  const url = new URL('http://electric:3000/v1/shape?table=tasks&offset=-1');
  const failed = (code: string, nested = false) => {
    const socket = Object.assign(new Error(`read ${code}`), { code });
    return new TypeError('fetch failed', {
      cause: nested ? Object.assign(new Error('other side closed'), { cause: socket }) : socket,
    });
  };

  it.each([
    ['ECONNRESET', false],
    ['UND_ERR_SOCKET', false],
    ['EPIPE', false],
    ['ECONNRESET', true],
  ])('reads again once after a stale socket fails with %s (nested: %s)', async (code, nested) => {
    const answer = new Response('[]', { status: 200 });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(failed(code, nested))
      .mockResolvedValueOnce(answer);
    expect(await fetchShape(url, fetcher)).toBe(answer);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, url);
  });

  it('fails when the fresh connection fails too', async () => {
    const second = failed('ECONNRESET');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(failed('ECONNRESET'))
      .mockRejectedValueOnce(second)
      .mockResolvedValue(new Response('[]'));
    await expect(fetchShape(url, fetcher)).rejects.toBe(second);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a refused connection', failed('ECONNREFUSED')],
    ['an abort', new DOMException('This operation was aborted', 'AbortError')],
    ['an error with no cause', new TypeError('fetch failed')],
  ])('does not read again after %s', async (_, error) => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(error);
    await expect(fetchShape(url, fetcher)).rejects.toBe(error);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('passes an error response through without reading again', async () => {
    const answer = new Response('{}', { status: 500 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(answer);
    expect(await fetchShape(url, fetcher)).toBe(answer);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps a retry inside its turn', async () => {
    const events: string[] = [];
    let calls = 0;
    const fetcher = vi.fn<typeof fetch>(async () => {
      calls++;
      events.push(`fetch ${calls}`);
      if (calls === 1) throw failed('ECONNRESET');
      return new Response('[]');
    });
    await Promise.all([
      openInTurn('user/tags', () => fetchShape(url, fetcher)),
      openInTurn('user/tags', async () => {
        events.push('next turn');
      }),
    ]);
    expect(events).toEqual(['fetch 1', 'fetch 2', 'next turn']);
  });
});
