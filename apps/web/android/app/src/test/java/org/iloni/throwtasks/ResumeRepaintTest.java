package org.iloni.throwtasks;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.Activity;
import android.content.Context;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import java.time.Duration;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class ResumeRepaintTest {
    private static final int FRAME_MS = 16;

    /** Records what the page is told; Robolectric's WebView draws nothing. */
    private static final class RecordingWebView extends WebView {
        int pauses;
        int resumes;

        RecordingWebView(Context context) {
            super(context);
        }

        @Override
        public void onPause() {
            pauses++;
        }

        @Override
        public void onResume() {
            resumes++;
        }
    }

    private RecordingWebView webView;
    private ResumeRepaint repaint;

    @Before
    public void setup() {
        Activity activity = Robolectric.buildActivity(Activity.class).setup().get();
        webView = new RecordingWebView(activity);
        repaint = new ResumeRepaint(webView);
        activity.setContentView(webView);
        activity.addContentView(repaint, new ViewGroup.LayoutParams(0, 0));
        idle(1000);
    }

    private static void idle(long ms) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms));
    }

    /** As ViewRootImpl does: every view in the window hears of it. */
    private void window(int visibility) {
        webView.getRootView().dispatchWindowVisibilityChanged(visibility);
    }

    private void draw() {
        webView.getViewTreeObserver().dispatchOnPreDraw();
    }

    private void assertPage(int pauses, int resumes) {
        assertEquals("pauses", pauses, webView.pauses);
        assertEquals("resumes", resumes, webView.resumes);
    }

    @Test
    public void aColdStartLeavesThePageAlone() {
        window(View.VISIBLE);
        draw();
        idle(1000);
        assertPage(0, 0);
    }

    @Test
    public void theViewHearsTheWindowWithoutTakingPartInItsLayout() {
        assertEquals(View.GONE, repaint.getVisibility());
        window(View.GONE);
        assertPage(1, 0);
    }

    @Test
    public void aHiddenPageResumesOnlyOnceItsWindowHasDrawnAndSettled() {
        window(View.GONE);
        assertPage(1, 0);

        window(View.VISIBLE);
        idle(5 * FRAME_MS);
        assertPage(1, 0);

        draw();
        assertPage(1, 0);
        idle(5 * FRAME_MS);
        assertPage(1, 1);
    }

    @Test
    public void laterDrawsAndTheTimeoutDoNotResumeItAgain() {
        window(View.GONE);
        window(View.VISIBLE);
        draw();
        idle(5 * FRAME_MS);
        draw();
        idle(2000);
        window(View.VISIBLE);
        draw();
        idle(2000);
        assertPage(1, 1);
    }

    @Test
    public void aWindowThatDoesNotDrawStillGetsItsPageBack() {
        window(View.GONE);
        window(View.VISIBLE);
        idle(499);
        assertPage(1, 0);
        idle(1);
        assertPage(1, 1);
    }

    @Test
    public void hidingAgainBeforeThePageResumesKeepsItPaused() {
        window(View.GONE);
        window(View.VISIBLE);
        window(View.INVISIBLE);
        draw();
        idle(2000);
        assertPage(1, 0);

        window(View.VISIBLE);
        draw();
        window(View.GONE);
        idle(2000);
        assertPage(1, 0);

        window(View.VISIBLE);
        draw();
        idle(5 * FRAME_MS);
        assertPage(1, 1);
    }

    @Test
    public void everyReturnResumesThePageOnce() {
        for (int round = 1; round <= 3; round++) {
            window(View.GONE);
            window(View.VISIBLE);
            draw();
            idle(1000);
            assertPage(round, round);
        }
    }

    @Test
    public void nothingRunsAfterTheActivityIsDestroyed() {
        window(View.GONE);
        window(View.VISIBLE);
        repaint.destroyed();
        draw();
        idle(2000);
        window(View.GONE);
        window(View.VISIBLE);
        draw();
        idle(2000);
        assertPage(1, 0);
    }
}
