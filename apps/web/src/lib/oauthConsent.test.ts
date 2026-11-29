import { expect, it } from 'vitest';
import { isLoopbackHost, safeCallback, suggestedName } from './oauthConsent';

it.each([
  'https://claude.ai/api/mcp/auth_callback?code=a&state=b',
  'http://127.0.0.1:53123/callback?code=a',
  'http://[::1]:53123/callback',
  'http://localhost:8080/',
])('returns to the registered callback %s', (url) => {
  expect(safeCallback(url)).toBe(url);
});

it.each([
  'javascript:alert(1)',
  'data:text/html,hi',
  'http://example.com/callback',
  'custom-app://callback',
  '/relative',
  '',
])('refuses to leave for %j', (url) => {
  expect(safeCallback(url)).toBeNull();
});

it('tells an app on this device from a hosted one', () => {
  expect(isLoopbackHost('127.0.0.1:53123')).toBe(true);
  expect(isLoopbackHost('[::1]:53123')).toBe(true);
  expect(isLoopbackHost('localhost')).toBe(true);
  expect(isLoopbackHost('localhost.example.com')).toBe(false);
});

it('suggests a name the server accepts', () => {
  expect(suggestedName('Claude')).toBe('Claude');
  expect(suggestedName('a'.repeat(120))).toBe('a'.repeat(80));
});
