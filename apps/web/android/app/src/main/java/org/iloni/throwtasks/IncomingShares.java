package org.iloni.throwtasks;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import androidx.core.content.IntentCompat;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What other apps shared, in a folder each until the web app has taken it over (ADR 0026). The
 * folder has the share as share.json, and its files under their ids. A file in share.json is
 * `ready`, or has the `problem` it was left out for, or is still being copied.
 *
 * Everything another app sends is untrusted: names, types and sizes are only what it says.
 */
final class IncomingShares {
    private static final String ID = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
    /** As in shareInbox.ts. */
    static final int MAX_FILES = 20;
    static final long MAX_BYTES = 1024L * 1024 * 1024;
    /** What copying leaves free on the phone. */
    private static final long RESERVE = 200L * 1024 * 1024;
    private static final int CHECK_EVERY = 1024 * 1024;
    /** How long another app may send nothing of a file. It can be fetching it from the internet. */
    private static final long STALL_MS = 120_000;
    private static final long POLL_MS = 200;

    /** The shares whose files this process is copying. Those of an earlier one were cut off. */
    private static final Set<String> copying = ConcurrentHashMap.newKeySet();

    /** A share as the web app reads it, and where the files are that it does not have yet. */
    static final class Share {
        final String id;
        final JSONObject json;
        final Map<String, Uri> sources = new LinkedHashMap<>();

        Share(String id, JSONObject json) {
            this.id = id;
            this.json = json;
        }
    }

    static boolean isShare(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction())
                || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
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

    static String newId() { return newId(0); }

    /** Ids made in the same millisecond sort by `order`. */
    private static String newId(int order) {
        SecureRandom random = new SecureRandom();
        long most = (System.currentTimeMillis() << 16) | 0x7000L | (order > 0 ? order & 0xfff : random.nextInt(4096));
        long least = (random.nextLong() & 0x3fffffffffffffffL) | 0x8000000000000000L;
        return new UUID(most, least).toString();
    }

    /** Reads a share without its files, with an error in place of one there is nothing of. */
    static Share read(Context context, Intent intent, String id) throws JSONException {
        String title = "";
        String text = "";
        Set<Uri> uris = new LinkedHashSet<>();
        try {
            title = text(intent, Intent.EXTRA_SUBJECT);
            if (title.isEmpty()) title = text(intent, Intent.EXTRA_TITLE);
            text = text(intent, Intent.EXTRA_TEXT);
            if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
                List<Uri> streams = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
                if (streams != null) uris.addAll(streams);
            } else {
                uris.add(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class));
            }
            // Some apps send only this, and Android repeats the files in it.
            ClipData clip = intent.getClipData();
            for (int i = 0; clip != null && i < clip.getItemCount(); i++) {
                CharSequence item = clip.getItemAt(i).getText();
                if (item != null && text.isEmpty()) text = item.toString();
                uris.add(clip.getItemAt(i).getUri());
            }
        } catch (RuntimeException error) {
            // Extras of a class that only the other app has.
            android.util.Log.w("ThrowShares", "Could not read a share", error);
        }
        uris.remove(null);

        JSONArray files = new JSONArray();
        Share share = new Share(id, new JSONObject().put("id", id).put("title", title).put("text", text).put("files", files));
        // A browser adds a picture of the page to its link, for the share menu to show.
        boolean isLink = "text/plain".equals(intent.getType()) && !text.trim().isEmpty();
        int kept = 0;
        for (Uri uri : uris) {
            // Beyond the first that is too many, only their number is told.
            JSONObject file = kept > MAX_FILES
                    ? new JSONObject().put("name", "").put("type", "")
                    : describe(context, uri, intent.getType());
            if (isLink && file.getString("type").startsWith("image/")) continue;
            if (!file.has("problem") && kept >= MAX_FILES) {
                file.put("problem", "many");
                kept++;
            }
            String fileId = newId(files.length() + 1);
            files.put(file.put("id", fileId).put("ready", false));
            if (file.has("problem")) continue;
            kept++;
            share.sources.put(fileId, uri);
        }
        if (text.trim().isEmpty() && title.trim().isEmpty() && files.length() == 0) share.json.put("error", "empty");
        return share;
    }

    private static String text(Intent intent, String key) {
        CharSequence value = intent.getCharSequenceExtra(key);
        if (value != null) return value.toString();
        // Several texts at once.
        List<CharSequence> values = Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())
                ? intent.getCharSequenceArrayListExtra(key) : null;
        if (values == null) return "";
        StringBuilder text = new StringBuilder();
        for (CharSequence line : values) if (line != null) text.append(text.length() == 0 ? "" : "\n").append(line);
        return text.toString();
    }

    /** What the other app says of a file, and why it cannot be taken if that is known already. */
    private static JSONObject describe(Context context, Uri uri, String sharedType) throws JSONException {
        JSONObject file = new JSONObject().put("name", "").put("type", "").put("size", JSONObject.NULL);
        if (!isForeign(context, uri)) return file.put("problem", "unreadable");
        ContentResolver resolver = context.getContentResolver();
        String name = "";
        String type = null;
        try (Cursor cursor = resolver.query(uri,
                new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameColumn >= 0 && !cursor.isNull(nameColumn)) name = cursor.getString(nameColumn);
                long size = sizeColumn >= 0 && !cursor.isNull(sizeColumn) ? cursor.getLong(sizeColumn) : 0;
                // Some apps say 0 when they do not know.
                if (size > 0) file.put("size", size);
                if (size > MAX_BYTES) file.put("problem", "large");
            }
        } catch (RuntimeException error) {
            // It may be readable all the same.
            android.util.Log.w("ThrowShares", "Could not read what a file is", error);
        }
        try {
            type = resolver.getType(uri);
        } catch (RuntimeException error) {
            android.util.Log.w("ThrowShares", "Could not read what type a file has", error);
        }
        return file.put("name", name).put("type", type(type, name, sharedType));
    }

    /** The first of these that says something: the provider, the file's extension, the share. */
    private static String type(String provided, String name, String shared) {
        String extension = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        String known = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
        for (String type : new String[] {provided, known, shared}) {
            if (type != null && type.contains("/") && !type.contains("*")
                    && !type.equalsIgnoreCase("application/octet-stream")) return type;
        }
        return "application/octet-stream";
    }

    /** Whether a file is another app's to share. Throw could also read its own private files. */
    private static boolean isForeign(Context context, Uri uri) {
        String authority = uri.getAuthority();
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || authority == null) return false;
        // It can start with a user's number.
        ProviderInfo provider = context.getPackageManager()
                .resolveContentProvider(authority.substring(authority.lastIndexOf('@') + 1), 0);
        return provider == null || !context.getPackageName().equals(provider.packageName);
    }

    /** Keeps a share, whole or not at all. Its files follow with `copy`. */
    static synchronized void save(File directory, Share share) throws IOException, JSONException {
        File folder = new File(directory, share.id);
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("No folder for the share");
        try {
            write(folder, share.json);
        } catch (IOException error) {
            remove(directory, share.id);
            throw error;
        }
        if (!share.sources.isEmpty()) copying.add(share.id);
    }

    private static void write(File folder, JSONObject json) throws IOException {
        File temporary = new File(folder, "share.tmp");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(json.toString().getBytes(StandardCharsets.UTF_8));
            output.getFD().sync();
        }
        if (!temporary.renameTo(new File(folder, "share.json"))) throw new IOException("Could not keep the share");
    }

    /**
     * Copies a saved share's files, one after the other, and calls `changed` after each. Takes as
     * long as the other app does to hand them over, so it needs a thread of its own. So does each
     * file: a read that the other app never answers cannot be ended, only left behind.
     */
    static void copy(Context context, File directory, Share share, Runnable changed) {
        try {
            for (Map.Entry<String, Uri> source : share.sources.entrySet()) {
                File target = new File(new File(directory, share.id), source.getKey());
                AtomicLong heard = new AtomicLong(System.nanoTime());
                Thread reader = new Thread(() -> settle(directory, share.id, target,
                        copy(context, source.getValue(), directory, share.id, target, heard)), "shared-file");
                reader.setDaemon(true);
                reader.start();
                while (reader.isAlive() && isAwaited(directory, share.id, source.getKey())) {
                    reader.join(POLL_MS);
                    if (System.nanoTime() - heard.get() > STALL_MS * 1_000_000) {
                        settle(directory, share.id, target, "unreadable");
                    }
                }
                changed.run();
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } finally {
            copying.remove(share.id);
            // What is left was cut off.
            changed.run();
        }
    }

    /** Copies one file, and returns why it could not, or null. */
    private static String copy(Context context, Uri uri, File directory, String id, File target, AtomicLong heard) {
        long size = 0;
        try (InputStream input = context.getContentResolver().openInputStream(uri)) {
            if (input == null) return "unreadable";
            if (!hasRoom(directory, 0)) return "full";
            if (!isAwaited(directory, id, target.getName())) return "unreadable";
            try (FileOutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[64 * 1024];
                long check = CHECK_EVERY;
                int read;
                while ((read = input.read(buffer)) != -1) {
                    heard.set(System.nanoTime());
                    size += read;
                    if (size > MAX_BYTES) return "large";
                    if (size >= check) {
                        check = size + CHECK_EVERY;
                        if (!hasRoom(directory, size)) return "full";
                        // Canceled, or left out.
                        if (!isAwaited(directory, id, target.getName())) return "unreadable";
                    }
                    output.write(buffer, 0, read);
                }
                output.getFD().sync();
            }
        } catch (IOException | RuntimeException error) {
            // A provider can throw anything, and the other app can be gone.
            android.util.Log.w("ThrowShares", "Could not copy a file", error);
            return hasRoom(directory, 0) ? "unreadable" : "full";
        }
        return size == 0 ? "blank" : null;
    }

    /** Whether the phone has room to go on. A copied file is copied twice more on its way to the server. */
    private static boolean hasRoom(File directory, long copied) {
        return directory.getUsableSpace() >= RESERVE + 2 * copied;
    }

    private static synchronized boolean isAwaited(File directory, String id, String fileId) {
        try {
            JSONObject json = find(directory, id);
            JSONObject file = json == null ? null : find(json, fileId);
            return file != null && !file.getBoolean("ready") && !file.has("problem");
        } catch (IOException | JSONException error) {
            return false;
        }
    }

    /** Notes how copying a file ended, unless nobody waits for it any more. */
    private static synchronized void settle(File directory, String id, File target, String problem) {
        boolean isKept = false;
        try {
            JSONObject json = find(directory, id);
            JSONObject file = json == null ? null : find(json, target.getName());
            if (file == null || file.has("problem")) return;
            if (problem == null) file.put("ready", true).put("size", target.length());
            else file.put("problem", problem);
            write(new File(directory, id), json);
            isKept = problem == null;
        } catch (IOException | JSONException error) {
            // It counts as cut off once the others are done.
            android.util.Log.w("ThrowShares", "Could not note a file", error);
        } finally {
            if (!isKept) target.delete();
        }
    }

    private static JSONObject find(File directory, String id) throws IOException, JSONException {
        File file = new File(new File(directory, id), "share.json");
        return file.isFile() ? new JSONObject(read(file)) : null;
    }

    private static JSONObject find(JSONObject share, String fileId) throws JSONException {
        JSONArray files = share.getJSONArray("files");
        for (int i = 0; i < files.length(); i++) {
            if (fileId.equals(files.getJSONObject(i).getString("id"))) return files.getJSONObject(i);
        }
        return null;
    }

    /** The shares the web app has not taken over, oldest first, with where their files are. */
    static synchronized JSONArray pending(File directory) throws IOException {
        JSONArray shares = new JSONArray();
        String[] ids = directory.list();
        if (ids == null) return shares;
        Arrays.sort(ids);
        for (String id : ids) {
            try {
                JSONObject share = find(directory, id);
                if (share == null) {
                    // Cut off before it was a share.
                    remove(directory, id);
                    continue;
                }
                JSONArray files = share.getJSONArray("files");
                for (int i = 0; i < files.length(); i++) {
                    JSONObject file = files.getJSONObject(i);
                    File copy = new File(new File(directory, id), file.getString("id"));
                    if (file.getBoolean("ready")) {
                        file.put("path", copy.getAbsolutePath());
                    } else if (!file.has("problem") && !copying.contains(id)) {
                        copy.delete();
                        file.put("problem", "unreadable");
                    }
                }
                shares.put(share);
            } catch (JSONException error) {
                // Never readable, so it would only keep the ones after it back.
                remove(directory, id);
            }
        }
        return shares;
    }

    /** Notes that the web app has a share, though not yet all of its files. */
    static synchronized void take(File directory, String id) throws IOException, JSONException {
        if (id == null || !id.matches(ID)) return;
        JSONObject share = find(directory, id);
        if (share != null) write(new File(directory, id), share.put("taken", true));
    }

    /** Lets go of one file, which the web app has or does not want. */
    static synchronized void release(File directory, String id, String fileId) throws IOException, JSONException {
        if (id == null || !id.matches(ID) || fileId == null || !fileId.matches(ID)) return;
        JSONObject share = find(directory, id);
        if (share == null) return;
        JSONArray left = new JSONArray();
        JSONArray files = share.getJSONArray("files");
        for (int i = 0; i < files.length(); i++) {
            if (!fileId.equals(files.getJSONObject(i).getString("id"))) left.put(files.getJSONObject(i));
        }
        write(new File(directory, id), share.put("files", left));
        new File(new File(directory, id), fileId).delete();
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

    static synchronized void remove(File directory, String id) {
        if (id == null || !id.matches(ID)) return;
        File folder = new File(directory, id);
        File[] files = folder.listFiles();
        if (files != null) for (File file : files) file.delete();
        folder.delete();
    }
}
