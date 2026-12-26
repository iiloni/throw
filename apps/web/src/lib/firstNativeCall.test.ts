import { afterEach, expect, it, vi } from 'vitest';
import page from '../../index.html?raw';

const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? '');
const script = scripts.find((source) => source.includes('nativePromise'));
const run = () => new Function(script ?? 'throw new Error("No script")')();

afterEach(() => {
  vi.unstubAllGlobals();
});

it('spends a page’s first native call, whose answer Android may lose, before the app loads', () => {
  expect(page.indexOf('nativePromise')).toBeLessThan(page.indexOf('type="module"'));
  const nativePromise = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('Capacitor', { nativePromise });
  run();
  expect(nativePromise).toHaveBeenCalledExactlyOnceWith('App', 'getInfo', {});
});

it('does nothing in a browser', () => {
  vi.stubGlobal('Capacitor', undefined);
  expect(run).not.toThrow();
});

it('leaves every script of the page whole', () => {
  expect(scripts).toHaveLength(page.split('<script>').length - 1);
  for (const source of scripts) expect(() => new Function(source)).not.toThrow();
});
