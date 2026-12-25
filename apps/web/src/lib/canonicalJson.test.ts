import { expect, it } from 'vitest';
import { canonicalJson } from './canonicalJson';

it('writes a value the same whatever order its keys come in, at any depth', () => {
  expect(canonicalJson([{ type: 'text', styles: { italic: true, bold: true } }])).toBe(
    canonicalJson([{ styles: { bold: true, italic: true }, type: 'text' }]),
  );
});

it('tells apart another value, or another order of a list', () => {
  expect(canonicalJson({ text: 'a' })).not.toBe(canonicalJson({ text: 'b' }));
  expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
});
