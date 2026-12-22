import type { LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchError, linkPreviewPolicy, safeFetch } from './safeFetch';

// The policy a server runs with, whatever this environment allows for its own E2E pages.
const options = { maxBytes: 1024, accept: [''], policy: linkPreviewPolicy(false) };
const resolveTo =
  (...addresses: string[]) =>
  async (): Promise<LookupAddress[]> =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

describe('safeFetch refuses', () => {
  it.each([
    'http://127.0.0.1:1/',
    'http://[::1]/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:7f00:1]/',
    'http://[64:ff9b::a00:1]/',
  ])('private address %s before connecting', async (url) => {
    await expect(safeFetch(url, options)).rejects.toThrow(/private/);
  });

  it('credentials and other schemes', async () => {
    await expect(safeFetch('http://user:pw@example.com/', options)).rejects.toThrow(FetchError);
    await expect(safeFetch('file:///etc/passwd', options)).rejects.toThrow(FetchError);
    await expect(safeFetch('nope', options)).rejects.toThrow(FetchError);
  });

  it('names that resolve to any private address, as a rebinding name would', async () => {
    await expect(
      safeFetch('http://rebind.example/', { ...options, resolve: resolveTo('192.168.1.5') }),
    ).rejects.toThrow(/private/);
    await expect(
      safeFetch('http://mixed.example/', {
        ...options,
        resolve: resolveTo('93.184.215.14', '127.0.0.1'),
      }),
    ).rejects.toThrow(/private/);
  });
});

// A loopback server stands in for the web; the policy lets tests reach it, and pins every
// name to it so redirects to other hosts are followed through the same checks.
describe('safeFetch against a server', () => {
  let server: Server;
  let base: string;
  let endlessClosed = false;
  const policy = linkPreviewPolicy(true);
  const resolve = resolveTo('127.0.0.1');

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url ?? '/';
      if (path === '/page') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<title>Hello</title>');
      } else if (path === '/gzip') {
        response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
        response.end(gzipSync('<title>Zipped</title>'));
      } else if (path === '/stacked') {
        // gzip applied first, then br.
        response.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip, br' });
        response.end(brotliCompressSync(gzipSync('<title>Twice</title>')));
      } else if (path === '/exact') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('x'.repeat(1024));
      } else if (path === '/endless-error') {
        // An error page that never ends: refusing it must not wait for its body.
        response.writeHead(500, { 'content-type': 'text/html' });
        endlessClosed = false;
        const timer = setInterval(() => response.write('x'.repeat(1024)), 5);
        response.on('close', () => {
          clearInterval(timer);
          endlessClosed = true;
        });
      } else if (path.startsWith('/hop/')) {
        const left = Number(path.slice(5));
        response.writeHead(302, { location: left ? `/hop/${left - 1}` : '/page' });
        response.end();
      } else if (path === '/to-private') {
        response.writeHead(302, { location: 'http://10.0.0.1/' });
        response.end();
      } else if (path === '/big') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('x'.repeat(4096));
      } else if (path === '/slow') {
        setTimeout(() => response.end('late'), 2000);
      } else if (path === '/json') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://localhost.test:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  const get = (path: string, extra: Partial<Parameters<typeof safeFetch>[1]> = {}) =>
    safeFetch(`${base}${path}`, { ...options, policy, resolve, ...extra });

  it('reads a page, decoded', async () => {
    const page = await get('/page');
    expect(page.body.toString()).toBe('<title>Hello</title>');
    expect(page.contentType).toContain('text/html');
    expect((await get('/gzip')).body.toString()).toBe('<title>Zipped</title>');
    expect((await get('/stacked')).body.toString()).toBe('<title>Twice</title>');
  });

  it('follows a few redirects and gives the final URL', async () => {
    const page = await get('/hop/2');
    expect(page.url).toBe(`${base}/page`);
    await expect(get('/hop/9')).rejects.toThrow(/Too many redirects/);
  });

  it('checks every redirect against the policy', async () => {
    await expect(get('/to-private')).rejects.toThrow(/private/);
  });

  it('caps bodies, time and content types', async () => {
    await expect(get('/big')).rejects.toThrow(/too large/);
    expect((await get('/exact')).body).toHaveLength(1024);
    // A refused answer's connection closes at once, long before the time limit would end it.
    await expect(get('/endless-error', { timeoutMs: 10_000 })).rejects.toThrow(/HTTP 500/);
    await expect.poll(() => endlessClosed, { timeout: 1000 }).toBe(true);
    expect((await get('/big', { truncate: true })).body).toHaveLength(1024);
    await expect(get('/slow', { timeoutMs: 200 })).rejects.toThrow();
    await expect(get('/json', { accept: ['text/html'] })).rejects.toThrow(/content type/);
    await expect(get('/missing')).rejects.toThrow(/HTTP 404/);
  });

  it('refuses loopback without the test policy', async () => {
    await expect(get('/page', { policy: linkPreviewPolicy(false) })).rejects.toThrow(/private/);
  });
});
