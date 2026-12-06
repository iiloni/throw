import { Capacitor } from '@capacitor/core';

/** How long frames are kept coming after the page is shown again. */
const REPAINT_MS = 1000;

/**
 * Redraws the page for a moment each time the Android app returns to it, in step with
 * `ResumeRepaint.java`.
 *
 * Android WebView can lose the frames it draws while its window is coming back. Its compositor
 * draws again only for something that changed, so a page at rest would stay blank until it is
 * touched, while one that keeps changing repairs itself. A change to any pixel sends the whole
 * page, so one that cannot be seen, fading by the compositor alone, is enough: it costs no
 * style, layout or script and moves nothing.
 */
export function repaintOnResume() {
  if (Capacitor.getPlatform() !== 'android') return () => {};

  let pixel: HTMLElement | undefined;
  const stop = () => {
    pixel?.remove();
    pixel = undefined;
  };
  const onVisibilityChange = () => {
    stop();
    if (document.visibilityState !== 'visible') return;
    pixel = document.createElement('div');
    pixel.setAttribute('aria-hidden', 'true');
    pixel.style.cssText =
      'position:fixed;top:0;left:0;width:1px;height:1px;pointer-events:none;background:#808080;will-change:opacity';
    document.body.append(pixel);
    // Never fully transparent: the compositor skips layers that cannot show.
    pixel.animate({ opacity: [0.01, 0.03, 0.01] }, REPAINT_MS).onfinish = stop;
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    stop();
  };
}
