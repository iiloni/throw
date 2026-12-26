package org.iloni.throwtasks;

import static org.junit.Assert.*;

import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import java.io.File;
import java.nio.file.Files;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class IncomingSharesTest {
    private static final Uri FILE = Uri.parse("content://other.app/file");

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private File directory;

    @Before
    public void setup() { directory = new File(folder.getRoot(), "incoming-shares"); }

    private static Intent send(String text) {
        Intent intent = new Intent(Intent.ACTION_SEND).setType("text/plain");
        return text == null ? intent : intent.putExtra(Intent.EXTRA_TEXT, text);
    }

    private static List<ResolveInfo> targets(Context context, Intent intent) {
        return context.getPackageManager().queryIntentActivities(intent.setPackage(context.getPackageName()), PackageManager.MATCH_DEFAULT_ONLY);
    }

    @Test
    public void theShareMenuListsThrowOnceUnderTheChosenIcon() {
        Context context = RuntimeEnvironment.getApplication();
        String[] icons = {"stable", "preview", "dev"};
        String[] aliases = {"StableIcon", "PreviewIcon", "DevIcon"};
        for (int i = AppIcons.defaultIndex(context); i >= 0; i--) {
            AppIcons.set(context, icons[i]);
            List<ResolveInfo> targets = targets(context, send("Words"));
            assertEquals(1, targets.size());
            assertEquals("org.iloni.throwtasks." + aliases[i], targets.get(0).activityInfo.name);
            assertEquals("org.iloni.throwtasks.MainActivity", targets.get(0).activityInfo.targetActivity);
        }
    }

    @Test
    public void theShareMenuOffersThrowNoFiles() {
        Context context = RuntimeEnvironment.getApplication();
        assertTrue(targets(context, new Intent(Intent.ACTION_SEND).setType("image/png")).isEmpty());
        assertTrue(targets(context, new Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain")).isEmpty());
    }

    @Test
    public void takesAShareOutOfAnIntentOnce() throws Exception {
        Intent intent = send("Words");
        Intent share = IncomingShares.take(intent);
        assertEquals("Words", IncomingShares.read(share, IncomingShares.newId()).getString("text"));
        assertNull(IncomingShares.take(intent));
        assertNull(IncomingShares.take(null));
        assertNull(IncomingShares.take(new Intent(Intent.ACTION_MAIN)));
    }

    @Test
    public void readsWhatWasSent() throws Exception {
        String id = IncomingShares.newId();
        JSONObject share = IncomingShares.read(send("https://example.com").putExtra(Intent.EXTRA_SUBJECT, "Example"), id);
        assertEquals(id, share.getString("id"));
        assertEquals("Example", share.getString("title"));
        assertEquals("https://example.com", share.getString("text"));
        assertEquals(0, share.getJSONArray("files").length());
        assertFalse(share.has("error"));

        Intent titled = send("Words").putExtra(Intent.EXTRA_TITLE, "Title");
        assertEquals("Title", IncomingShares.read(titled, id).getString("title"));
        Intent clip = send(null);
        clip.setClipData(ClipData.newPlainText("", "Only in the clip"));
        assertEquals("Only in the clip", IncomingShares.read(clip, id).getString("text"));
        // A browser adds a picture of the page to its link.
        assertFalse(IncomingShares.read(send("https://example.com").putExtra(Intent.EXTRA_STREAM, FILE), id).has("error"));
    }

    @Test
    public void saysWhyAShareCannotBeUsed() throws Exception {
        assertEquals("empty", IncomingShares.read(send(null), "id").getString("error"));
        assertEquals("empty", IncomingShares.read(send(" \n"), "id").getString("error"));
        assertEquals("files", IncomingShares.read(send(null).putExtra(Intent.EXTRA_STREAM, FILE), "id").getString("error"));
        Intent clip = send(null);
        clip.setClipData(ClipData.newRawUri("", FILE));
        assertEquals("files", IncomingShares.read(clip, "id").getString("error"));
    }

    @Test
    public void knowsAShareThatAndroidHandsOverAgain() {
        assertFalse(IncomingShares.isRepeat(send("Words"), false));
        assertTrue(IncomingShares.isRepeat(send("Words"), true));
        assertTrue(IncomingShares.isRepeat(send("Words").addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY), false));
        assertFalse(IncomingShares.isRepeat(new Intent(Intent.ACTION_MAIN), true));
        assertFalse(IncomingShares.isRepeat(null, true));
    }

    @Test
    public void keepsSharesInOrderUntilTheyAreTaken() throws Exception {
        assertEquals(0, IncomingShares.pending(directory).length());
        String first = "019b0000-0000-7000-8000-000000000001";
        String second = "019b0000-0000-7000-8000-000000000002";
        IncomingShares.save(directory, IncomingShares.read(send("Zwei – 二"), second));
        IncomingShares.save(directory, IncomingShares.read(send("One"), first));
        JSONArray pending = IncomingShares.pending(directory);
        assertEquals(2, pending.length());
        assertEquals(first, pending.getJSONObject(0).getString("id"));
        assertEquals("Zwei – 二", pending.getJSONObject(1).getString("text"));

        IncomingShares.remove(directory, first);
        pending = IncomingShares.pending(directory);
        assertEquals(1, pending.length());
        assertEquals(second, pending.getJSONObject(0).getString("id"));
        assertFalse(new File(directory, first).exists());
    }

    @Test
    public void aShareCutShortOrDamagedDoesNotHoldBackTheOthers() throws Exception {
        File cut = new File(directory, IncomingShares.newId());
        assertTrue(cut.mkdirs());
        Files.write(new File(cut, "share.tmp").toPath(), "{\"id\"".getBytes());
        File damaged = new File(directory, IncomingShares.newId());
        assertTrue(damaged.mkdirs());
        Files.write(new File(damaged, "share.json").toPath(), "{\"id\"".getBytes());
        IncomingShares.save(directory, IncomingShares.read(send("Whole"), IncomingShares.newId()));
        assertEquals(1, IncomingShares.pending(directory).length());
        assertFalse(damaged.exists());
    }

    @Test
    public void takesAwayOnlyShares() throws Exception {
        File other = folder.newFolder("other");
        assertTrue(new File(other, "keep").createNewFile());
        assertTrue(directory.mkdirs());
        for (String id : new String[] {"../other", "", ".", null}) IncomingShares.remove(directory, id);
        assertTrue(new File(other, "keep").exists());
        assertTrue(directory.exists());
    }

    @Test
    public void makesIdsTheWebAppTakes() {
        String id = IncomingShares.newId();
        assertTrue(id, id.matches("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"));
        long time = Long.parseLong(id.replace("-", "").substring(0, 12), 16);
        assertTrue(Math.abs(System.currentTimeMillis() - time) < 60_000);
    }
}
