import { describe, expect, it } from 'vitest';
import { openInTurn } from './shapes';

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
