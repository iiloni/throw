import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Color, contrast, over, parseColor, type Scheme, tokenColor } from './test/colors';

const css = readFileSync(resolve(import.meta.dirname, 'styles.css'), 'utf8');
const color = (name: string, scheme: Scheme) => tokenColor(css, name, scheme);

/** Every color a tag or a project gives its tasks' cards and chips. */
function tints(scheme: Scheme): [name: string, tint: Color][] {
  const pairs = [...css.matchAll(/--tint: light-dark\((oklch\(.+\)), (oklch\(.+\))\);/g)];
  const hues = [...css.matchAll(/--tint-hue: (\d+);/g)].map((match) => match[1] ?? '');
  return pairs.flatMap((pair) => {
    const tint = (scheme === 'light' ? pair[1] : pair[2]) ?? '';
    const colors = tint.includes('var(')
      ? hues.map((hue) => tint.replace('var(--tint-hue, 0)', hue))
      : [tint];
    return colors.map((each): [string, Color] => [`the tint ${each}`, parseColor(each)]);
  });
}

/** What text sits on, with glass and washes as they are painted. */
function surfaces(scheme: Scheme): [name: string, surface: Color][] {
  const page = color('background', scheme);
  const card = color('card', scheme);
  const wash = (alpha: number, under: Color) =>
    over({ ...color('foreground', scheme), alpha }, under);
  return [
    ['the page', page],
    ['a card', card],
    ['a popover', color('popover', scheme)],
    ['glass over the page', over(color('glass', scheme), page)],
    ['an open sheet', over(color('glass-open', scheme), page)],
    ['--secondary', color('secondary', scheme)],
    ['--search-surface', color('search-surface', scheme)],
    ['--accent', color('accent', scheme)],
    // `bg-foreground/[0.06]` and its neighbors: fields, rows under the pointer, chosen chips.
    ...[0.04, 0.06, 0.08].map((alpha): [string, Color] => [
      `a ${alpha * 100}% wash on the page`,
      wash(alpha, page),
    ]),
    ...(scheme === 'light' ? tints(scheme) : []),
  ];
}

describe.each(['light', 'dark'] as const)('text in the %s theme', (scheme) => {
  it.each(['foreground', 'muted-foreground', 'destructive'])('--%s is readable', (token) => {
    const unreadable = surfaces(scheme)
      .map(([name, surface]) => [name, contrast(color(token, scheme), surface)] as const)
      .filter(([, ratio]) => Number(ratio.toFixed(2)) < 4.5);
    expect(unreadable).toEqual([]);
  });

  it('keeps a destructive menu item and label readable on their own tint', () => {
    const ink = color('destructive', scheme);
    for (const alpha of [0.1, 0.12])
      expect(
        contrast(ink, over({ ...ink, alpha }, color('popover', scheme))),
      ).toBeGreaterThanOrEqual(4.5);
  });
});

it('measures every tint', () => {
  expect(tints('light')).toHaveLength(17);
});
