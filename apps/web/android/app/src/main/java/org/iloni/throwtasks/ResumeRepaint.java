package org.iloni.throwtasks;

import android.annotation.SuppressLint;
import android.view.View;
import android.view.ViewTreeObserver;
import android.webkit.WebView;

/**
 * Puts the page back on screen when its window is shown again (a warm resume).
 *
 * While the window is hidden, WebView drops the page's tiles and the renderer that shows them.
 * Chromium redraws the whole page when the page turns from hidden to visible, but by default it
 * does that as soon as the window's visibility changes, alongside the rebuilding of the surface.
 * If that one frame is lost, the compositor believes the page is already on screen: with no
 * damage it answers every later draw of the view with nothing, and the window shows only the
 * WebView's background until something in the page changes, such as a touch. Invalidating or
 * laying out the view and visual state callbacks cause no damage, so they cannot bring it back.
 *
 * So the page is paused while its window is hidden, and resumed only after the window has drawn
 * again. The page still sees one hidden and one visible change per trip to the background. The
 * web app's `lib/resumeRepaint.ts` then keeps frames coming for a moment, in case one is lost
 * later still.
 *
 * This is an empty view because only views hear of their window's visibility on every supported
 * Android version. The activity's lifecycle is no substitute: a window can be hidden and shown
 * again without the activity stopping.
 */
@SuppressLint("ViewConstructor")
final class ResumeRepaint extends View {
    /** Frames to leave after the window's first one, for the surface to settle. */
    private static final int SETTLE_FRAMES = 2;
    /** A page must never stay paused in a shown window, even one that does not draw. */
    private static final long DRAW_TIMEOUT_MS = 500;

    private final WebView webView;
    private final Runnable settle = this::settle;
    private final Runnable resume = this::resumePage;
    private final ViewTreeObserver.OnPreDrawListener firstDraw = () -> {
        stopWatchingDraws();
        framesLeft = SETTLE_FRAMES;
        postOnAnimation(settle);
        return true;
    };
    private ViewTreeObserver watched;
    private int framesLeft;
    private boolean paused;
    private boolean destroyed;

    ResumeRepaint(WebView webView) {
        super(webView.getContext());
        this.webView = webView;
        setVisibility(GONE);
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        super.onWindowVisibilityChanged(visibility);
        if (destroyed) return;
        if (visibility == VISIBLE) windowShown();
        else windowHidden();
    }

    /** The WebView is about to be destroyed with its activity. */
    void destroyed() {
        destroyed = true;
        cancel();
    }

    private void windowHidden() {
        cancel();
        if (paused) return;
        paused = true;
        webView.onPause();
    }

    private void windowShown() {
        // A cold start was never paused: the launch screen waits for its first frame.
        if (!paused) return;
        cancel();
        watched = webView.getViewTreeObserver();
        watched.addOnPreDrawListener(firstDraw);
        postDelayed(resume, DRAW_TIMEOUT_MS);
    }

    private void settle() {
        if (--framesLeft > 0) postOnAnimation(settle);
        else resumePage();
    }

    private void resumePage() {
        cancel();
        paused = false;
        webView.onResume();
    }

    private void cancel() {
        stopWatchingDraws();
        removeCallbacks(settle);
        removeCallbacks(resume);
    }

    private void stopWatchingDraws() {
        if (watched != null && watched.isAlive()) watched.removeOnPreDrawListener(firstDraw);
        watched = null;
    }
}
