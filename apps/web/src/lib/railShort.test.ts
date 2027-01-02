import { expect, it } from 'vitest';
import { ENOUGH_PROJECTS, foldsRail } from './railShort';

// What a foldable's inner screen leaves inside the rail's padding, and a tall desktop window.
const FOLDABLE = 677;
const TALL = 1026;
const rail = { height: FOLDABLE, projects: 7, quiet: true, folded: false };

it('folds a rail that has no room for its projects, and no other', () => {
  expect(foldsRail(rail)).toBe(true);
  expect(foldsRail({ ...rail, projects: 3 })).toBe(false);
  expect(foldsRail({ ...rail, height: TALL })).toBe(false);
});

it('leaves a tall rail whole, however many projects it has', () => {
  expect(foldsRail({ ...rail, height: TALL, projects: 40 })).toBe(false);
  expect(foldsRail({ ...rail, projects: ENOUGH_PROJECTS })).toBe(
    foldsRail({ ...rail, projects: 40 }),
  );
});

it('counts Quiet mode only where the workspace has it', () => {
  expect(foldsRail({ ...rail, projects: 4 })).toBe(true);
  expect(foldsRail({ ...rail, projects: 3, height: 640 })).toBe(true);
  expect(foldsRail({ ...rail, projects: 3, height: 640, quiet: false })).toBe(false);
});

it('does not flip back and forth at the limit', () => {
  const limit = 477 + 46 + 7 * 52;
  expect(foldsRail({ ...rail, height: limit })).toBe(false);
  expect(foldsRail({ ...rail, height: limit - 1 })).toBe(true);
  expect(foldsRail({ ...rail, height: limit + 1, folded: true })).toBe(true);
  expect(foldsRail({ ...rail, height: limit + 24, folded: true })).toBe(false);
});
