package org.iloni.throwtasks;

import static org.junit.Assert.*;

import android.content.ClipData;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class IncomingSharesTest {
    private static final Uri FILE = Uri.parse("content://other.app/file");

    /** Another app's files: the name is the last part of the address, and `type` and `size` say the rest. */
    public static class OtherApp extends ContentProvider {
        @Override
        public boolean onCreate() { return true; }

        @Override
        public Cursor query(Uri uri, String[] columns, String selection, String[] arguments, String order) {
            if (uri.getQueryParameter("broken") != null) throw new IllegalStateException("Gone");
            MatrixCursor cursor = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
            String size = uri.getQueryParameter("size");
            cursor.addRow(new Object[] {uri.getQueryParameter("name"), size == null ? null : Long.parseLong(size)});
            return cursor;
        }

        @Override
        public String getType(Uri uri) { return uri.getQueryParameter("type"); }

        @Override
        public Uri insert(Uri uri, ContentValues values) { return null; }

        @Override
        public int delete(Uri uri, String selection, String[] arguments) { return 0; }

        @Override
        public int update(Uri uri, ContentValues values, String selection, String[] arguments) { return 0; }
    }

    private final Context context = RuntimeEnvironment.getApplication();

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private File directory;

    @Before
    public void setup() {
        directory = new File(folder.getRoot(), "incoming-shares");
        ProviderInfo provider = new ProviderInfo();
        provider.authority = "other.app";
        Robolectric.buildContentProvider(OtherApp.class).create(provider);
    }

    /** A file of the other app, with content if it has any. */
    private Uri file(String query, String content) {
        Uri uri = Uri.parse("content://other.app/file?" + query);
        if (content != null) {
            Shadows.shadowOf(context.getContentResolver()).registerInputStreamSupplier(uri, () -> new ByteArrayInputStream(content.getBytes()));
        }
        return uri;
    }

    private static Intent sendAll(Uri... files) {
        return new Intent(Intent.ACTION_SEND_MULTIPLE).setType("*/*")
                .putParcelableArrayListExtra(Intent.EXTRA_STREAM, new ArrayList<>(Arrays.asList(files)));
    }

    private JSONObject read(Intent intent, String id) throws Exception { return IncomingShares.read(context, intent, id).json; }

    private void save(Intent intent, String id) throws Exception {
        IncomingShares.save(directory, IncomingShares.read(context, intent, id));
    }

    private IncomingShares.Share receive(Intent intent) throws Exception {
        IncomingShares.Share share = IncomingShares.read(context, intent, IncomingShares.newId());
        IncomingShares.save(directory, share);
        IncomingShares.copy(context, directory, share, () -> {});
        return share;
    }

    private JSONObject onlyFile(JSONObject share) throws Exception {
        assertEquals(1, share.getJSONArray("files").length());
        return share.getJSONArray("files").getJSONObject(0);
    }

    private String[] stored(String id) { return new File(directory, id).list(); }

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
    public void theShareMenuOffersThrowForFiles() {
        for (String type : new String[] {"image/png", "video/mp4", "application/pdf", "*/*"}) {
            assertEquals(1, targets(context, new Intent(Intent.ACTION_SEND).setType(type)).size());
            assertEquals(1, targets(context, new Intent(Intent.ACTION_SEND_MULTIPLE).setType(type)).size());
        }
    }

    @Test
    public void takesAShareOutOfAnIntentOnce() throws Exception {
        Intent intent = send("Words");
        Intent share = IncomingShares.take(intent);
        assertEquals("Words", read(share, IncomingShares.newId()).getString("text"));
        assertNull(IncomingShares.take(intent));
        assertNotNull(IncomingShares.take(sendAll(FILE)));
        assertNull(IncomingShares.take(null));
        assertNull(IncomingShares.take(new Intent(Intent.ACTION_MAIN)));
    }

    @Test
    public void readsWhatWasSent() throws Exception {
        String id = IncomingShares.newId();
        JSONObject share = read(send("https://example.com").putExtra(Intent.EXTRA_SUBJECT, "Example"), id);
        assertEquals(id, share.getString("id"));
        assertEquals("Example", share.getString("title"));
        assertEquals("https://example.com", share.getString("text"));
        assertEquals(0, share.getJSONArray("files").length());
        assertFalse(share.has("error"));

        Intent titled = send("Words").putExtra(Intent.EXTRA_TITLE, "Title");
        assertEquals("Title", read(titled, id).getString("title"));
        Intent clip = send(null);
        clip.setClipData(ClipData.newPlainText("", "Only in the clip"));
        assertEquals("Only in the clip", read(clip, id).getString("text"));
        // A browser adds a picture of the page to its link.
        Uri picture = file("name=page.png&type=image/png", "x");
        assertEquals(0, read(send("https://example.com").putExtra(Intent.EXTRA_STREAM, picture), id).getJSONArray("files").length());
        Intent several = new Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain");
        several.putCharSequenceArrayListExtra(Intent.EXTRA_TEXT, new ArrayList<>(Arrays.asList("One", "Two")));
        assertEquals("One\nTwo", read(several, id).getString("text"));
    }

    @Test
    public void saysWhyAShareCannotBeUsed() throws Exception {
        assertEquals("empty", read(send(null), "id").getString("error"));
        assertEquals("empty", read(send(" \n"), "id").getString("error"));
        assertEquals("empty", read(sendAll(), "id").getString("error"));
    }

    @Test
    public void listsFilesAsTheOtherAppDescribesThem() throws Exception {
        Uri photo = file("name=Beach.jpg&type=image/jpeg&size=5", "photo");
        Uri unnamed = file("size=0", "words");
        Intent intent = sendAll(photo, unnamed, null, photo).putExtra(Intent.EXTRA_TEXT, "Look");
        // Android repeats them here, and some apps send them only here.
        ClipData clip = ClipData.newRawUri("", photo);
        clip.addItem(new ClipData.Item(file("name=notes.pdf", "clip")));
        intent.setClipData(clip);
        JSONObject share = read(intent, "id");
        assertEquals("Look", share.getString("text"));
        JSONArray files = share.getJSONArray("files");
        assertEquals(3, files.length());
        JSONObject first = files.getJSONObject(0);
        assertEquals("Beach.jpg", first.getString("name"));
        assertEquals("image/jpeg", first.getString("type"));
        assertEquals(5, first.getLong("size"));
        assertFalse(first.getBoolean("ready"));
        assertTrue(files.getJSONObject(1).isNull("size"));
        assertEquals("application/octet-stream", files.getJSONObject(1).getString("type"));
        assertTrue(first.getString("id").compareTo(files.getJSONObject(1).getString("id")) < 0);
        // The share's own type, where it says one.
        Intent video = new Intent(Intent.ACTION_SEND).setType("video/mp4").putExtra(Intent.EXTRA_STREAM, unnamed);
        assertEquals("video/mp4", onlyFile(read(video, "id")).getString("type"));
    }

    @Test
    public void copiesFilesAndLetsGoOfThemOneByOne() throws Exception {
        Uri photo = file("name=Beach.jpg&type=image/jpeg&size=999", "photo");
        String id = receive(sendAll(photo, file("name=b.txt", "words"))).id;
        JSONArray files = IncomingShares.pending(directory).getJSONObject(0).getJSONArray("files");
        JSONObject first = files.getJSONObject(0);
        assertTrue(first.getBoolean("ready"));
        // What was copied, not what was announced.
        assertEquals(5, first.getLong("size"));
        assertEquals("photo", new String(Files.readAllBytes(new File(first.getString("path")).toPath())));

        IncomingShares.release(directory, id, first.getString("id"));
        assertFalse(new File(first.getString("path")).exists());
        JSONObject second = onlyFile(IncomingShares.pending(directory).getJSONObject(0));
        assertEquals("b.txt", second.getString("name"));
        IncomingShares.remove(directory, id);
        assertFalse(new File(directory, id).exists());
    }

    @Test
    public void leavesOutWhatItCannotTakeAndKeepsTheRest() throws Exception {
        Uri gone = file("name=gone.txt&broken=1", null);
        Shadows.shadowOf(context.getContentResolver()).registerInputStreamSupplier(gone, () -> { throw new SecurityException("Not yours"); });
        Uri cut = file("name=cut.txt", null);
        Shadows.shadowOf(context.getContentResolver()).registerInputStreamSupplier(cut, () -> new InputStream() {
            private int left = 100;

            @Override
            public int read() throws IOException {
                if (left == 0) throw new IOException("The other app is gone");
                left--;
                return 1;
            }
        });
        String id = receive(sendAll(
                Uri.parse("file:///data/data/org.iloni.throwtasks/databases/private"),
                Uri.parse("content://" + context.getPackageName() + ".fileprovider/app_update/app.apk"),
                Uri.parse("content://0@" + context.getPackageName() + ".fileprovider/app_update/app.apk"),
                gone, cut,
                file("name=empty.txt", ""),
                file("name=huge.mp4&size=" + (IncomingShares.MAX_BYTES + 1), "x"),
                file("name=good.txt", "good"))).id;
        JSONArray files = IncomingShares.pending(directory).getJSONObject(0).getJSONArray("files");
        String[] problems = {"unreadable", "unreadable", "unreadable", "unreadable", "unreadable", "blank", "large", null};
        assertEquals(problems.length, files.length());
        for (int i = 0; i < problems.length; i++) {
            assertEquals(problems[i], files.getJSONObject(i).optString("problem", null));
        }
        assertTrue(files.getJSONObject(7).getBoolean("ready"));
        // Nothing stays of the others.
        assertEquals(2, stored(id).length);
    }

    @Test
    public void takesOnlySoManyFiles() throws Exception {
        List<Uri> uris = new ArrayList<>();
        for (int i = 0; i < IncomingShares.MAX_FILES + 3; i++) uris.add(file("name=" + i, "x"));
        IncomingShares.Share share = IncomingShares.read(context, sendAll(uris.toArray(new Uri[0])), "id");
        assertEquals(IncomingShares.MAX_FILES, share.sources.size());
        JSONArray files = share.json.getJSONArray("files");
        assertEquals(IncomingShares.MAX_FILES + 3, files.length());
        assertFalse(files.getJSONObject(IncomingShares.MAX_FILES - 1).has("problem"));
        for (int i = IncomingShares.MAX_FILES; i < files.length(); i++) {
            assertEquals("many", files.getJSONObject(i).getString("problem"));
        }
    }

    @Test
    public void stopsCopyingAShareThatWasCanceled() throws Exception {
        IncomingShares.Share share = IncomingShares.read(context, sendAll(FILE), IncomingShares.newId());
        IncomingShares.save(directory, share);
        int[] read = {0};
        Shadows.shadowOf(context.getContentResolver()).registerInputStreamSupplier(FILE, () -> new InputStream() {
            @Override
            public int read() { return 1; }

            @Override
            public int read(byte[] buffer, int offset, int length) {
                // Without end, but for the cancel.
                if (++read[0] == 40) IncomingShares.remove(directory, share.id);
                return length;
            }
        });
        IncomingShares.copy(context, directory, share, () -> {});
        assertTrue(read[0] < 100);
        assertFalse(new File(directory, share.id).exists());
        assertEquals(0, IncomingShares.pending(directory).length());
    }

    @Test(timeout = 30_000)
    public void aFileThatNeverComesHoldsUpNoOtherOnceItIsLeftOut() throws Exception {
        CountDownLatch asked = new CountDownLatch(1);
        CountDownLatch never = new CountDownLatch(1);
        Uri stuck = file("name=stuck.jpg", null);
        Shadows.shadowOf(context.getContentResolver()).registerInputStreamSupplier(stuck, () -> new InputStream() {
            @Override
            public int read() {
                asked.countDown();
                try {
                    never.await();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                }
                return -1;
            }
        });
        IncomingShares.Share share = IncomingShares.read(context, sendAll(stuck, file("name=good.txt", "good")), IncomingShares.newId());
        IncomingShares.save(directory, share);
        Thread copy = new Thread(() -> IncomingShares.copy(context, directory, share, () -> {}));
        copy.start();
        asked.await();
        IncomingShares.release(directory, share.id, share.sources.keySet().iterator().next());
        copy.join();
        never.countDown();
        assertTrue(onlyFile(IncomingShares.pending(directory).getJSONObject(0)).getBoolean("ready"));
    }

    @Test
    public void knowsFilesThatWereCutOffWithTheApp() throws Exception {
        IncomingShares.Share share = IncomingShares.read(context, sendAll(FILE).putExtra(Intent.EXTRA_TEXT, "Words"), IncomingShares.newId());
        IncomingShares.save(directory, share);
        assertFalse(onlyFile(IncomingShares.pending(directory).getJSONObject(0)).has("problem"));
        // An app that was killed is no longer copying, and left half a file.
        String cut = IncomingShares.newId();
        File other = new File(directory, cut);
        assertTrue(other.mkdirs());
        Files.copy(new File(new File(directory, share.id), "share.json").toPath(), new File(other, "share.json").toPath());
        String fileId = share.sources.keySet().iterator().next();
        Files.write(new File(other, fileId).toPath(), "half".getBytes());
        IncomingShares.remove(directory, share.id);
        JSONObject pending = IncomingShares.pending(directory).getJSONObject(0);
        assertEquals("Words", pending.getString("text"));
        assertEquals("unreadable", onlyFile(pending).getString("problem"));
        assertFalse(new File(other, fileId).exists());
    }

    @Test
    public void remembersWhatTheWebAppHas() throws Exception {
        String id = receive(sendAll(file("name=a", "x"))).id;
        assertFalse(IncomingShares.pending(directory).getJSONObject(0).has("taken"));
        IncomingShares.take(directory, id);
        assertTrue(IncomingShares.pending(directory).getJSONObject(0).getBoolean("taken"));
        // Neither brings back a share that is gone.
        IncomingShares.remove(directory, id);
        IncomingShares.take(directory, id);
        IncomingShares.release(directory, id, IncomingShares.newId());
        assertEquals(0, IncomingShares.pending(directory).length());
    }

    @Test
    public void readsSharesOfTheVersionBefore() throws Exception {
        File old = new File(directory, IncomingShares.newId());
        assertTrue(old.mkdirs());
        String json = "{\"id\":\"" + old.getName() + "\",\"title\":\"\",\"text\":\"Words\",\"files\":[]}";
        Files.write(new File(old, "share.json").toPath(), json.getBytes());
        assertEquals("Words", IncomingShares.pending(directory).getJSONObject(0).getString("text"));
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
        save(send("Zwei – 二"), second);
        save(send("One"), first);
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
        save(send("Whole"), IncomingShares.newId());
        assertEquals(1, IncomingShares.pending(directory).length());
        assertFalse(damaged.exists());
        assertFalse(cut.exists());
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
