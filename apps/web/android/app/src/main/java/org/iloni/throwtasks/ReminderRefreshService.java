package org.iloni.throwtasks;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.function.BooleanSupplier;
import org.json.JSONObject;

/** Android schedules this network job hourly, including while the WebView is closed. */
public class ReminderRefreshService extends JobService {
    private volatile JobParameters running;

    @Override
    public boolean onStartJob(JobParameters job) {
        running = job;
        new Thread(() -> {
            refresh(this, () -> running == job, ReminderRefreshService::request);
            if (running == job) jobFinished(job, false);
        }, "Throw reminder refresh").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters job) {
        running = null;
        return true;
    }

    interface Request {
        JSONObject send(JSONObject settings, String path, JSONObject data) throws Exception;
    }

    static void refresh(Context context, BooleanSupplier active, Request request) {
        JSONObject settings;
        JSONObject pending;
        String owner;
        long revision;
        synchronized (ReminderAlarms.class) {
            settings = ReminderAlarms.settings(context);
            if (!ReminderAlarms.enabled(context) || settings.optBoolean("unsent") || settings.optString("token").isEmpty()) return;
            owner = ReminderAlarms.account(context);
            revision = ReminderAlarms.revision;
            pending = ReminderAlarms.pending(context, owner);
        }
        try {
            for (Iterator<String> ids = pending.keys(); ids.hasNext();) {
                if (!active.getAsBoolean() || revision != ReminderAlarms.revision) return;
                String task = ids.next();
                long until = pending.getLong(task);
                if (until > System.currentTimeMillis()) {
                    request.send(settings, "/api/reminders/" + task + "/snooze", new JSONObject().put("until", until));
                }
            }
            if (!active.getAsBoolean() || revision != ReminderAlarms.revision) return;
            JSONObject feed = request.send(settings, "/api/reminders/alarms", null);
            synchronized (ReminderAlarms.class) {
                if (!active.getAsBoolean() || revision != ReminderAlarms.revision) return;
                ReminderAlarms.refreshed(context, owner, feed.getJSONArray("alarms"));
            }
        } catch (Expired expired) {
            synchronized (ReminderAlarms.class) {
                if (revision == ReminderAlarms.revision) ReminderAlarms.clear(context, owner, true);
            }
        } catch (Exception unavailable) {
            // Offline, old server or interrupted transfer: keep the local schedule and retry next hour.
        }
    }

    private static class Expired extends Exception {}

    private static HttpURLConnection open(JSONObject settings, String path) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(settings.getString("server") + path).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(20_000);
        connection.setReadTimeout(20_000);
        connection.setRequestProperty("Authorization", "Bearer " + settings.getString("token"));
        connection.setRequestProperty("X-Throw-Protocol", settings.getString("protocol"));
        return connection;
    }

    private static String read(HttpURLConnection connection) throws Exception {
        try (InputStream input = connection.getInputStream()) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int n; (n = input.read(buffer)) != -1;) bytes.write(buffer, 0, n);
            return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    /**
     * Whether a 401 means that the session has ended. The server marks its own (ADR 0003). One
     * without the mark can be a proxy's or an older server's, so the server is asked: it answers
     * null for a session that has ended.
     */
    private static boolean hasExpired(JSONObject settings, HttpURLConnection refused) throws Exception {
        if (refused.getHeaderField("X-Throw-Protocol") != null) return true;
        HttpURLConnection connection = open(settings, "/api/auth/get-session");
        try {
            return connection.getResponseCode() == 200 && read(connection).trim().equals("null");
        } finally {
            connection.disconnect();
        }
    }

    static JSONObject request(JSONObject settings, String path, JSONObject data) throws Exception {
        HttpURLConnection connection = open(settings, path);
        try {
            if (data != null) {
                connection.setRequestMethod("PUT");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream stream = connection.getOutputStream()) {
                    stream.write(data.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            if (status == 401 && hasExpired(settings, connection)) throw new Expired();
            if (status != 200) throw new java.io.IOException("HTTP " + status);
            return new JSONObject(read(connection));
        } finally {
            connection.disconnect();
        }
    }
}
