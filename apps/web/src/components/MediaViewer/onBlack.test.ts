import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('gives what lies on black the dark theme’s own colors', () => {
  const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8');
  const [, utility = ''] = /@utility on-black \{([^}]*)\}/.exec(css) ?? [];
  const tokens = [...utility.matchAll(/^ {2}(--[\w-]+): (.*);$/gm)];
  expect(tokens.length).toBeGreaterThan(5);
  for (const [, name, value] of tokens) {
    const [, theme = ''] = new RegExp(`^ {2}${name}: (.*);$`, 'm').exec(css) ?? [];
    expect(theme === value || theme.endsWith(`, ${value})`), name).toBe(true);
  }
});
