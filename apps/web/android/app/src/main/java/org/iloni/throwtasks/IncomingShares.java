package org.iloni.throwtasks;

import android.content.ClipData;
import android.content.Intent;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What other apps shared, in a folder each until the web app has taken it over (ADR 0026). The
 * folder has the share as share.json, and is where its files will go once Throw takes those.
 */
final class IncomingShares {
    private static final String ID = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

    static boolean isShare(Intent intent) {
        return intent != null && Intent.ACTION_SEND.equals(intent.getAction());
    }

    /**
     * Whether Android hands over a share again that an earlier activity had. It keeps the intent
     * that started a task, for when it restores the activity or the task is opened from Recents.
     */
    static boolean isRepeat(Intent intent, boolean restored) {
        return isShare(intent)
                && (restored || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0);
    }

    /**
     * Takes the share out of an intent, or returns null if it has none. A start of the app hands
     * plugins its intent twice, and the activity keeps it. Neither may make a second share.
     */
    static Intent take(Intent intent) {
        if (!isShare(intent)) return null;
        Intent share = new Intent(intent);
        intent.setAction(Intent.ACTION_MAIN);
        return share;
    }

    static String newId() {
        SecureRandom random = new SecureRandom();
        long most = (System.currentTimeMillis() << 16) | 0x7000L | random.nextInt(4096);
        long least = (random.nextLong() & 0x3fffffffffffffffL) | 0x8000000000000000L;
        return new UUID(most, least).toString();
    }

    /** The share as the web app reads it, with an error in place of one it cannot use. */
    static JSONObject read(Intent intent, String id) throws JSONException {
        String title = "";
        String text = "";
        boolean files = false;
        try {
            title = text(intent, Intent.EXTRA_SUBJECT);
            if (title.isEmpty()) title = text(intent, Intent.EXTRA_TITLE);
            text = text(intent, Intent.EXTRA_TEXT);
            files = intent.hasExtra(Intent.EXTRA_STREAM);
            // Some apps send only this.
            ClipData clip = intent.getClipData();
            for (int i = 0; clip != null && text.isEmpty() && i < clip.getItemCount(); i++) {
                CharSequence item = clip.getItemAt(i).getText();
                if (item != null) text = item.toString();
                else files |= clip.getItemAt(i).getUri() != null;
            }
        } catch (RuntimeException error) {
            // Extras of a class that only the other app has.
            android.util.Log.w("ThrowShares", "Could not read a share", error);
        }
        JSONObject share = new JSONObject().put("id", id).put("title", title).put("text", text)
                .put("files", new JSONArray());
        if (!text.trim().isEmpty()) return share;
        if (files) return share.put("error", "files");
        return title.trim().isEmpty() ? share.put("error", "empty") : share;
    }

    private static String text(Intent intent, String key) {
        CharSequence value = intent.getCharSequenceExtra(key);
        return value == null ? "" : value.toString();
    }

    /** Keeps a share, whole or not at all. */
    static void save(File directory, JSONObject share) throws IOException, JSONException {
        File folder = new File(directory, share.getString("id"));
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("No folder for the share");
        File temporary = new File(folder, "share.tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(share.toString().getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        } catch (IOException error) {
            remove(directory, share.getString("id"));
            throw error;
        }
        if (!temporary.renameTo(new File(folder, "share.json"))) throw new IOException("Could not keep the share");
    }

    /** The shares the web app has not taken over, oldest first. */
    static JSONArray pending(File directory) throws IOException {
        JSONArray shares = new JSONArray();
        String[] ids = directory.list();
        if (ids == null) return shares;
        Arrays.sort(ids);
        for (String id : ids) {
            File file = new File(new File(directory, id), "share.json");
            if (!file.isFile()) continue;
            try {
                shares.put(new JSONObject(read(file)));
            } catch (JSONException error) {
                // Never readable, so it would only keep the ones after it back.
                remove(directory, id);
            }
        }
        return shares;
    }

    private static String read(File file) throws IOException {
        try (FileInputStream input = new FileInputStream(file);
                ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
            return output.toString("UTF-8");
        }
    }

    static void remove(File directory, String id) {
        if (id == null || !id.matches(ID)) return;
        File folder = new File(directory, id);
        File[] files = folder.listFiles();
        if (files != null) for (File file : files) file.delete();
        folder.delete();
    }
}
