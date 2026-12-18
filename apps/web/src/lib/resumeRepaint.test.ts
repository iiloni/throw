import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repaintOnResume } from './resumeRepaint';

const { getPlatform } = vi.hoisted(() => ({ getPlatform: vi.fn(() => 'android') }));
vi.mock('@capacitor/core', () => ({ Capacitor: { getPlatform } }));

const animations: Array<{ element: Element; onfinish: (() => void) | null }> = [];
const originalAnimate = Element.prototype.animate;
let cleanup: () => void;

function show(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  getPlatform.mockReturnValue('android');
  animations.length = 0;
  Element.prototype.animate = vi.fn(function (this: Element) {
    const animation = { element: this, onfinish: null };
    animations.push(animation);
    return animation as unknown as Animation;
  });
  cleanup = () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Element.prototype.animate = originalAnimate;
});

describe('repaintOnResume', () => {
  it('draws an unseen pixel while the page returns, and clears it away', () => {
    cleanup = repaintOnResume();
    expect(document.body.childElementCount).toBe(0);

    show('hidden');
    expect(document.body.childElementCount).toBe(0);

    show('visible');
    expect(document.body.childElementCount).toBe(1);
    const pixel = document.body.firstElementChild as HTMLElement;
    expect(pixel.style.position).toBe('fixed');
    expect(pixel.style.pointerEvents).toBe('none');
    expect(pixel.getAttribute('aria-hidden')).toBe('true');

    animations[0]?.onfinish?.();
    expect(document.body.childElementCount).toBe(0);
  });

  it('keeps one pixel however often the page comes and goes', () => {
    cleanup = repaintOnResume();
    show('visible');
    show('hidden');
    expect(document.body.childElementCount).toBe(0);
    show('visible');
    show('visible');
    expect(document.body.childElementCount).toBe(1);
    expect(document.body.firstElementChild).toBe(animations.at(-1)?.element);
  });

  it('stops when it is cleaned up', () => {
    repaintOnResume()();
    show('visible');
    expect(document.body.childElementCount).toBe(0);
  });

  it('leaves browsers alone', () => {
    getPlatform.mockReturnValue('web');
    cleanup = repaintOnResume();
    show('visible');
    expect(document.body.childElementCount).toBe(0);
  });
});
