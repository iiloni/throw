package org.iloni.throwtasks;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The active account's offline alarms (ADR 0021). All changes, including job results, serialize here. */
final class ReminderAlarms {
    static final String ACTION_RING = "org.iloni.throwtasks.REMINDER_RING";
    static final String ACTION_SNOOZE = "org.iloni.throwtasks.REMINDER_SNOOZE";
    static final String ACTION_DONE = "org.iloni.throwtasks.REMINDER_DONE";
    static final String ACTION_OPEN = "org.iloni.throwtasks.OPEN_TASK";
    static final String TASK = "taskId";
    static final String ACCOUNT = "account";
    private static final String CHANNEL = "reminders";
    private static final int REFRESH_JOB = 223;
    private static final long REFRESH_MS = 60L * 60 * 1000;

    // A foreground sync or notification action invalidates a job's in-flight snapshot.
    static volatile long revision;

    // The open page, told of a notification's Snooze so its outbox takes the deadline at once.
    static volatile Runnable snoozed;

    private ReminderAlarms() {}

    static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("reminders", Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return preferences(context).getBoolean("enabled", false);
    }

    static String account(Context context) {
        return preferences(context).getString(ACCOUNT, "");
    }

    private static JSONObject object(SharedPreferences prefs, String key) {
        try {
            return new JSONObject(prefs.getString(key, "{}"));
        } catch (JSONException ignored) {
            return new JSONObject();
        }
    }

    private static JSONObject alarmsByTask(JSONArray list) throws JSONException {
        JSONObject alarms = new JSONObject();
        for (int i = 0; i < list.length(); i++) {
            JSONObject alarm = list.getJSONObject(i);
            alarms.put(alarm.getString(TASK), alarm);
        }
        return alarms;
    }

    static synchronized void sync(Context context, String owner, JSONObject settings, JSONArray alarms) throws JSONException {
        JSONObject byTask = alarmsByTask(alarms);
        revision++;
        if (!account(context).equals(owner)) clear(context, account(context), true);
        else {
            // The page's snapshot keeps spent reminders, so one it leaves out was cleared or trashed:
            // its notification must not offer a Snooze that would ring it again.
            for (Iterator<String> ids = object(preferences(context), "alarms").keys(); ids.hasNext();) {
                String task = ids.next();
                if (!byTask.has(task)) dismiss(context, task);
            }
        }
        preferences(context).edit().putString(ACCOUNT, owner).putString("settings", settings.toString())
                .putString("alarms", byTask.toString()).apply();
        schedule(context);
    }

    /** The job sent every pending snooze before fetching. Its revision check holds our lock. */
    static synchronized void refreshed(Context context, String owner, JSONArray alarms) throws JSONException {
        preferences(context).edit().putString("alarms", alarmsByTask(alarms).toString())
                .remove("pending:" + owner).apply();
        revision++;
        schedule(context);
    }

    static synchronized void setEnabled(Context context, boolean enabled) {
        revision++;
        preferences(context).edit().putBoolean("enabled", enabled).apply();
        if (!enabled) NotificationManagerCompat.from(context).cancelAll();
        schedule(context);
    }

    static synchronized JSONObject settings(Context context) {
        return object(preferences(context), "settings");
    }

    static synchronized JSONObject pending(Context context, String owner) {
        return object(preferences(context), "pending:" + owner);
    }

    /** A response to an older snooze must never acknowledge a second tap. */
    static synchronized void acknowledge(Context context, String owner, String task, long until) {
        JSONObject pending = pending(context, owner);
        if (pending.optLong(task) != until) return;
        revision++;
        pending.remove(task);
        preferences(context).edit().putString("pending:" + owner, pending.toString()).apply();
    }

    static synchronized void snooze(Context context, String owner, String task, String title, String body) {
        if (!enabled(context) || !account(context).equals(owner)) return;
        JSONObject pending = pending(context, owner);
        revision++;
        long until = System.currentTimeMillis() + settings(context).optInt("snoozeMinutes", 30) * 60_000L;
        try {
            JSONObject alarms = object(preferences(context), "alarms");
            // The last occurrence may already have left the server's feed when Snooze is tapped.
            if (!alarms.has(task)) alarms.put(task, new JSONObject().put(TASK, task)
                    .put("title", title).put("body", body).put("times", new JSONArray()));
            pending.put(task, until);
            preferences(context).edit().putString("pending:" + owner, pending.toString())
                    .putString("alarms", alarms.toString()).apply();
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
        dismiss(context, task);
        schedule(context);
        Runnable page = snoozed;
        if (page != null) page.run();
    }

    private static Intent intent(Context context, Class<?> target, String action, String owner, String task) {
        Uri identity = new Uri.Builder().scheme("throw").authority("reminder")
                .appendPath(owner).appendPath(task).build();
        return new Intent(context, target).setAction(action).setData(identity)
                .putExtra(TASK, task).putExtra(ACCOUNT, owner);
    }

    private static PendingIntent alarm(Context context, String owner, String task, int flags) {
        return PendingIntent.getBroadcast(context, 0, intent(context, ReminderReceiver.class, ACTION_RING, owner, task),
                flags | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void cancelTimers(Context context) {
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        SharedPreferences prefs = preferences(context);
        for (String task : prefs.getStringSet("scheduled", new HashSet<>())) {
            PendingIntent timer = alarm(context, account(context), task, PendingIntent.FLAG_NO_CREATE);
            if (timer != null) manager.cancel(timer);
        }
        prefs.edit().remove("scheduled").apply();
    }

    static synchronized void schedule(Context context) {
        cancelTimers(context);
        String owner = account(context);
        boolean active = enabled(context) && !owner.isEmpty();
        refreshInBackground(context, active && !settings(context).optString("token").isEmpty());
        if (!active) return;
        SharedPreferences prefs = preferences(context);
        JSONObject alarms = object(prefs, "alarms");
        JSONObject history = object(prefs, "rung:" + owner);
        JSONObject pending = pending(context, owner);
        long now = System.currentTimeMillis();
        long cutoff = now - ReminderTimes.LATE_MS;
        // Keep deduplication after the server advances a reminder: a stale SQLite snapshot may follow.
        for (Iterator<String> ids = history.keys(); ids.hasNext();) {
            JSONObject last = history.optJSONObject(ids.next());
            if (last == null || last.optLong("at") < cutoff) ids.remove();
        }
        Set<String> scheduled = new HashSet<>();
        for (Iterator<String> ids = alarms.keys(); ids.hasNext();) {
            String task = ids.next();
            JSONObject alarm = alarms.optJSONObject(task);
            JSONArray list = alarm.optJSONArray("times");
            List<String> times = new ArrayList<>();
            for (int i = 0; list != null && i < list.length(); i++) times.add(list.optString(i));
            TimeZone zone = alarm.isNull("timeZone") ? TimeZone.getDefault() : TimeZone.getTimeZone(alarm.optString("timeZone"));
            JSONObject last = history.optJSONObject(task);
            long after = Math.max(cutoff - 1, last == null ? 0 : last.optLong("at"));
            String wall = last != null && String.valueOf(list).equals(last.optString("times")) ? last.optString("wall") : "";
            long snooze = pending.optLong(task, alarm.optLong("snoozedUntil"));
            long next = ReminderTimes.next(times, snooze, zone, after, wall);
            if (next >= 0 && next <= now) {
                ring(context, owner, task, alarm);
                String due = ReminderTimes.due(times, zone, after, now, wall);
                if (!due.isEmpty()) wall = due;
                try {
                    history.put(task, new JSONObject().put("at", now).put("wall", wall).put("times", String.valueOf(list)));
                } catch (JSONException error) {
                    throw new IllegalStateException(error);
                }
                next = ReminderTimes.next(times, snooze, zone, now, wall);
            }
            if (next < 0) continue;
            AlarmManager manager = context.getSystemService(AlarmManager.class);
            PendingIntent timer = alarm(context, owner, task, PendingIntent.FLAG_UPDATE_CURRENT);
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || manager.canScheduleExactAlarms()) {
                manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, timer);
            } else {
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next, timer);
            }
            scheduled.add(task);
        }
        prefs.edit().putStringSet("scheduled", scheduled).putString("rung:" + owner, history.toString()).apply();
    }

    private static void refreshInBackground(Context context, boolean wanted) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        if (!wanted) jobs.cancel(REFRESH_JOB);
        else if (jobs.getPendingJob(REFRESH_JOB) == null) {
            jobs.schedule(new JobInfo.Builder(REFRESH_JOB, new ComponentName(context, ReminderRefreshService.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPeriodic(REFRESH_MS).setPersisted(true).build());
        }
    }

    private static NotificationCompat.Builder notification(Context context, String title, String body) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Task reminders", NotificationManager.IMPORTANCE_HIGH);
            context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        // The small icon is Throw's mark on every channel, so the chosen app icon shows in its
        // accent. A shade that shows app icons instead (SystemUI's notifications redesign) draws
        // the APK's manifest icon, which no app can change at runtime; preview builds use
        // Stable's there, as Catch does (THR-256).
        // The small icon has its own drawable, cropped to the mark: the launcher's monochrome
        // layer keeps the adaptive safe zone, which would halve the mark in the status bar.
        int icon = AppIcons.selectedIndex(context);
        return new NotificationCompat.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_stat_throw)
                .setColor(AppIcons.glowColor(context, icon))
                .setContentTitle(title).setContentText(body.isEmpty() ? null : body)
                .setCategory(NotificationCompat.CATEGORY_REMINDER).setPriority(NotificationCompat.PRIORITY_HIGH)
                .setDefaults(NotificationCompat.DEFAULT_ALL).setAutoCancel(true);
    }

    private static void post(Context context, String tag, NotificationCompat.Builder builder) {
        try {
            NotificationManagerCompat.from(context).notify(tag, 0, builder.build());
        } catch (SecurityException denied) {
            // Notifications were disabled in Android settings.
        }
    }

    private static void ring(Context context, String owner, String task, JSONObject alarm) {
        String title = alarm.optString("title", "Reminder");
        String body = alarm.optString("body");
        int flags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        Intent open = intent(context, MainActivity.class, ACTION_OPEN, owner, task)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Intent snooze = intent(context, ReminderReceiver.class, ACTION_SNOOZE, owner, task)
                .putExtra("title", title).putExtra("body", body);
        Intent done = intent(context, ReminderReceiver.class, ACTION_DONE, owner, task);
        post(context, task, notification(context, title, body)
                .setContentIntent(PendingIntent.getActivity(context, 0, open, flags))
                .addAction(0, "Snooze", PendingIntent.getBroadcast(context, 0, snooze, flags))
                .addAction(0, "Done", PendingIntent.getBroadcast(context, 0, done, flags)));
    }

    static void test(Context context) {
        post(context, "test", notification(context, "Throw notifications are on", "Task reminders will appear here."));
    }

    static void dismiss(Context context, String task) {
        NotificationManagerCompat.from(context).cancel(task, 0);
    }

    /** Switching keeps unsent snoozes and ring history for this account's next visit. */
    static synchronized void clear(Context context, String owner, boolean switching) {
        SharedPreferences prefs = preferences(context);
        if (owner == null || account(context).equals(owner)) {
            revision++;
            cancelTimers(context);
            NotificationManagerCompat.from(context).cancelAll();
            SharedPreferences.Editor edit = prefs.edit().remove(ACCOUNT).remove("settings").remove("alarms");
            if (!switching) edit.remove("enabled");
            if (owner == null && !switching) edit.clear();
            edit.apply();
            refreshInBackground(context, false);
        }
        if (owner != null && !switching) prefs.edit().remove("pending:" + owner).remove("rung:" + owner).apply();
    }
}
