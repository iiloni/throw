package org.iloni.throwtasks;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.content.pm.PackageInfo;
import android.content.pm.Signature;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class AppUpdatesTest {

    @Test
    public void takesNoAnswerAboutTheSignerForARefusal() {
        // What Android 9 and 10 answer for a file when asked in the new way only.
        assertNull(AppUpdatesPlugin.signatures(new PackageInfo()));

        Signature[] ours = {new Signature("30")};
        assertTrue(AppUpdatesPlugin.sameSigner(ours, new Signature[] {new Signature("30")}));
        assertFalse(AppUpdatesPlugin.sameSigner(ours, new Signature[] {new Signature("31")}));
        assertFalse(AppUpdatesPlugin.sameSigner(ours, null));
        assertFalse(AppUpdatesPlugin.sameSigner(null, null));
        assertFalse(AppUpdatesPlugin.sameSigner(new Signature[0], new Signature[0]));
    }

    @Test
    public void readsTheSignerAnOlderAnswerNames() {
        PackageInfo info = new PackageInfo();
        info.signatures = new Signature[] {new Signature("30")};
        assertTrue(AppUpdatesPlugin.sameSigner(info.signatures, AppUpdatesPlugin.signatures(info)));
    }
}
