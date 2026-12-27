package org.iloni.throwtasks;

import static org.junit.Assert.assertEquals;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.job.JobScheduler;
import android.content.Intent;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import android.content.Context;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlarmManager;
import org.robolectric.shadows.ShadowNotificationManager;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = {24, 36})
public class ReminderAlarmsTest {
    private static final String TASK = "0199a000-0000-7000-8000-000000000001";
    private static final String ACCOUNT = "alice";

    private Context context;
    private ShadowNotificationManager notifications;

    @Before
    public void setup() {
        context = RuntimeEnvironment.getApplication();
        ReminderAlarms.clear(context, null, false);
        ReminderAlarms.preferences(context).edit().putBoolean("enabled", true).apply();
        notifications = Shadows.shadowOf(context.getSystemService(NotificationManager.class));
    }

    /** A wall clock time in UTC, some minutes from now (or ago, when negative). */
    private static String wall(int minutes) {
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(System.currentTimeMillis() + minutes * 60_000L);
    }

    private static JSONArray alarms(String... times) throws Exception {
        JSONArray list = new JSONArray();
        for (String time : times) list.put(time);
        return new JSONArray().put(new JSONObject()
                .put("taskId", TASK)
                .put("title", "Call the bank")
                .put("body", "")
                .put("times", list)
                .put("timeZone", "UTC")
                .put("snoozedUntil", JSONObject.NULL));
    }

    private void sync(JSONArray alarms) throws Exception {
        ReminderAlarms.sync(context, ACCOUNT, new JSONObject().put("label", "Alice"), alarms);
    }

    @Test
    public void ringsADueReminderOnce() throws Exception {
        sync(alarms(wall(-2)));
        assertEquals(1, notifications.size());
        ReminderAlarms.dismiss(context, TASK);

        sync(alarms(wall(-2)));
        assertEquals(0, notifications.size());
    }

    @Test
    public void doesNotRingAgainWhenAnOlderCopyOfTheReminderComesBack() throws Exception {
        String time = wall(-2);
        sync(alarms(time));
        assertEquals(1, notifications.size());
        // Done on the notification.
        ReminderAlarms.dismiss(context, TASK);

        // The server moved the reminder on, and the background check brought that.
        sync(new JSONArray());

        // The app opens on the reminders it kept, from before the server moved it on.
        sync(alarms(time));
        assertEquals(0, notifications.size());
    }

    @Test
    public void stillRingsTheReminderSetAgainForLater() throws Exception {
        sync(alarms(wall(-2)));
        ReminderAlarms.dismiss(context, TASK);
        sync(new JSONArray());

        sync(alarms(wall(5)));
        assertEquals(0, notifications.size());
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
    }

    @Test
    public void setsOneExactIdleAlarmForTheNextWallTime() throws Exception {
        ShadowAlarmManager.setCanScheduleExactAlarms(true);
        String next = wall(5);
        sync(alarms(next, wall(10)));
        ShadowAlarmManager timers = Shadows.shadowOf(context.getSystemService(AlarmManager.class));
        assertEquals(1, timers.getScheduledAlarms().size());
        ShadowAlarmManager.ScheduledAlarm timer = timers.peekNextScheduledAlarm();
        assertEquals(ShadowAlarmManager.WINDOW_EXACT, timer.getWindowLengthMs());
        assertEquals(true, timer.isAllowWhileIdle());
        assertEquals(ReminderTimes.instant(next, TimeZone.getTimeZone("UTC")), timer.triggerAtTime);
    }

    @Test
    public void withdrawsTheNotificationOfAReminderTheAppNoLongerHas() throws Exception {
        sync(alarms(wall(-2)));
        assertEquals(1, notifications.size());
        // Cleared or trashed: its Snooze must not ring it again.
        sync(new JSONArray());
        assertEquals(0, notifications.size());
    }

    @Test
    public void tellsTheOpenPageOfTheActiveAccountsSnooze() throws Exception {
        int[] told = {0};
        ReminderAlarms.snoozed = () -> told[0]++;
        try {
            sync(alarms(wall(-2)));
            ReminderAlarms.snooze(context, ACCOUNT, TASK, "Call the bank", "");
            assertEquals(1, told[0]);
            ReminderAlarms.snooze(context, "bob", TASK, "Call the bank", "");
            assertEquals(1, told[0]);
        } finally {
            ReminderAlarms.snoozed = null;
        }
    }

    @Test
    public void suppressesOccurrencesOverOneDayLate() throws Exception {
        sync(alarms(wall(-1450)));
        assertEquals(0, notifications.size());
    }

    @Test
    public void snoozesASpentReminderAndKeepsTheLaterTap() throws Exception {
        sync(alarms(wall(-2)));
        sync(new JSONArray());
        ReminderAlarms.snooze(context, ACCOUNT, TASK, "Call the bank", "");
        long until = ReminderAlarms.pending(context, ACCOUNT).getLong(TASK);
        assertEquals(0, notifications.size());
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
        ReminderAlarms.acknowledge(context, ACCOUNT, TASK, until - 1);
        assertEquals(until, ReminderAlarms.pending(context, ACCOUNT).getLong(TASK));
        ReminderAlarms.clear(context, ACCOUNT, true);
        assertEquals(0, ReminderAlarms.settings(context).length());
        ReminderAlarms.snooze(context, ACCOUNT, TASK, "Old notification", "");
        assertEquals(until, ReminderAlarms.pending(context, ACCOUNT).getLong(TASK));
        ReminderAlarms.clear(context, ACCOUNT, false);
        assertEquals(0, ReminderAlarms.pending(context, ACCOUNT).length());
    }

    @Test
    public void notificationsTakeTheChosenAppIconsAccent() throws Exception {
        String[] icons = {"stable", "preview", "dev"};
        int channel = AppIcons.defaultIndex(context);
        ReminderAlarms.test(context);
        Notification first = notifications.getNotification("test", 0);
        assertEquals(AppIcons.glowColor(context, channel), first.color);
        assertEquals(R.drawable.ic_stat_throw, first.getSmallIcon().getResId());
        // A preview build switched to Stable, then back, and dev through every icon.
        for (int round = 0; round < 2; round++) {
            for (int i = channel; i >= 0; i--) {
                AppIcons.set(context, icons[i]);
                ReminderAlarms.clear(context, ACCOUNT, false);
                ReminderAlarms.preferences(context).edit().putBoolean("enabled", true).apply();
                sync(alarms(wall(-1)));
                Notification posted = notifications.getNotification(TASK, 0);
                assertEquals(icons[i], AppIcons.glowColor(context, i), posted.color);
                assertEquals(R.drawable.ic_stat_throw, posted.getSmallIcon().getResId());
            }
        }
    }

    @Test
    public void doneDismissesThisOccurrenceAndTheTapNamesTheTaskAndAccount() throws Exception {
        sync(alarms(wall(-1), wall(5)));
        Notification posted = notifications.getAllNotifications().get(0);
        assertEquals("Snooze", posted.actions[0].title);
        assertEquals("Done", posted.actions[1].title);
        Intent open = Shadows.shadowOf(posted.contentIntent).getSavedIntent();
        assertEquals(TASK, open.getStringExtra(ReminderAlarms.TASK));
        assertEquals(ACCOUNT, open.getStringExtra(ReminderAlarms.ACCOUNT));
        new ReminderReceiver().onReceive(context, Shadows.shadowOf(posted.actions[1].actionIntent).getSavedIntent());
        assertEquals(0, notifications.size());
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
    }

    @Test
    public void refreshSendsPendingSnoozesAndReplacesOnlyASyncedSchedule() throws Exception {
        List<String> calls = new ArrayList<>();
        JSONObject settings = new JSONObject().put("server", "https://throw.example")
                .put("protocol", "1").put("token", "test-session").put("unsent", true);
        ReminderAlarms.sync(context, ACCOUNT, settings, alarms(wall(-1)));
        assertEquals(60 * 60_000L, context.getSystemService(JobScheduler.class).getAllPendingJobs().get(0).getIntervalMillis());
        ReminderAlarms.snooze(context, ACCOUNT, TASK, "Time", "");
        long until = ReminderAlarms.pending(context, ACCOUNT).getLong(TASK);
        ReminderRefreshService.Request server = (session, path, data) -> {
            assertEquals("test-session", session.getString("token"));
            calls.add(path);
            if (data != null) assertEquals(until, data.getLong("until"));
            return new JSONObject().put("alarms", new JSONArray());
        };
        ReminderRefreshService.refresh(context, () -> true, server);
        assertEquals(0, calls.size());
        assertEquals(1, ReminderAlarms.pending(context, ACCOUNT).length());

        ReminderAlarms.sync(context, ACCOUNT, settings.put("unsent", false), alarms(wall(5)));
        ReminderRefreshService.refresh(context, () -> true, server);
        assertEquals(java.util.Arrays.asList("/api/reminders/" + TASK + "/snooze", "/api/reminders/alarms"), calls);
        assertEquals(0, ReminderAlarms.pending(context, ACCOUNT).length());
        assertEquals(0, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
    }

    /** Refreshes against a server that answers the first request with a 401, and then `session`. */
    private int alarmsLeftAfterA401(String mark, String session) throws Exception {
        try (ServerSocket server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))) {
            Thread answers = new Thread(() -> {
                for (String answer : new String[] {"401 Unauthorized\r\n" + mark + "Content-Length: 0\r\n\r\n", session}) {
                    try (Socket socket = server.accept()) {
                        BufferedReader request = new BufferedReader(new InputStreamReader(socket.getInputStream()));
                        for (String line; (line = request.readLine()) != null && !line.isEmpty();) {}
                        socket.getOutputStream().write(("HTTP/1.1 " + answer).getBytes(StandardCharsets.UTF_8));
                    } catch (IOException closed) {
                        return;
                    }
                }
            });
            answers.start();
            JSONObject settings = new JSONObject().put("server", "http://127.0.0.1:" + server.getLocalPort())
                    .put("protocol", "1").put("token", "session");
            ReminderAlarms.sync(context, ACCOUNT, settings, alarms(wall(5)));
            ReminderRefreshService.refresh(context, () -> true, ReminderRefreshService::request);
            server.close();
            answers.join();
        }
        return ReminderAlarms.preferences(context).getStringSet("scheduled", new HashSet<>()).size();
    }

    private static String ok(String body) {
        return "200 OK\r\nContent-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body;
    }

    @Test
    public void onlyTheServerItselfEndsTheSession() throws Exception {
        String gone = "401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        // A proxy's: the session stands, or nothing says otherwise.
        assertEquals(1, alarmsLeftAfterA401("Connection: close\r\n", ok("{\"user\":{\"id\":\"alice\"}}")));
        assertEquals(1, alarmsLeftAfterA401("Connection: close\r\n", gone));
        assertEquals(1, alarmsLeftAfterA401("Connection: close\r\n", ok("<html></html>")));
        // The server's own, an older server's, or one that a proxy put its page over.
        assertEquals(0, alarmsLeftAfterA401("Connection: close\r\nX-Throw-Protocol: 1\r\n", gone));
        assertEquals(0, alarmsLeftAfterA401("Connection: close\r\n", ok("null")));
    }

    @Test
    public void aRefreshCannotReplaceANewerLocalEditOrRestoreASignedOutSession() throws Exception {
        JSONObject settings = new JSONObject().put("token", "session");
        ReminderAlarms.sync(context, ACCOUNT, settings, new JSONArray());
        ReminderRefreshService.refresh(context, () -> true, (session, path, data) -> {
            ReminderAlarms.sync(context, ACCOUNT, settings, alarms(wall(5)));
            return new JSONObject().put("alarms", new JSONArray());
        });
        assertEquals(1, ReminderAlarms.preferences(context).getStringSet("scheduled", null).size());
        ReminderRefreshService.refresh(context, () -> true, (session, path, data) -> {
            ReminderAlarms.clear(context, ACCOUNT, false);
            return new JSONObject().put("alarms", alarms(wall(2)));
        });
        assertEquals("", ReminderAlarms.account(context));
        assertEquals(0, ReminderAlarms.settings(context).length());
        assertEquals(0, context.getSystemService(JobScheduler.class).getAllPendingJobs().size());
    }
}
