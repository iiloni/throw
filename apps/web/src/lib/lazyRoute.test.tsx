import { lazyRouteComponent } from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import { Component, type ReactNode, Suspense } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The router reloads the page when a route's code is missing, as after an update. Our patch of
// it leaves a page alone that is already leaving, since that is what cancelled the request.

const missing = new TypeError('error loading dynamically imported module: /assets/page.js');
// jsdom cannot reload. The router notes each reload here first, so that it makes only one.
const reloaded = () => sessionStorage.getItem(`tanstack_router_reload:${missing.message}`) === '1';

class Failure extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  override render = () => (this.state.failed ? <p>Failed</p> : this.props.children);
}

async function open() {
  const code = Promise.withResolvers<{ default: () => ReactNode }>();
  const Page = lazyRouteComponent(() => code.promise);
  await act(async () => {
    render(
      <Failure>
        <Suspense fallback={<p>Loading</p>}>
          <Page />
        </Suspense>
      </Failure>,
    );
  });
  return code;
}

const leave = () => window.dispatchEvent(new Event('beforeunload'));

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('reloads at once for code that is missing', async () => {
  const code = await open();
  await act(async () => code.reject(missing));
  expect(reloaded()).toBe(true);
});

it('does not reload a page that is leaving, unless it is still here later', async () => {
  const code = await open();
  leave();
  await act(async () => code.reject(missing));
  await act(() => vi.advanceTimersByTimeAsync(9_000));
  expect(reloaded()).toBe(false);
  expect(screen.getByText('Loading')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(reloaded()).toBe(true);
});

it('shows a page whose code arrives after all', async () => {
  const code = await open();
  leave();
  await act(async () => code.resolve({ default: () => <p>Here</p> }));
  expect(screen.getByText('Here')).toBeTruthy();
  expect(reloaded()).toBe(false);
});
