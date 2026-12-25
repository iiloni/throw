# Reminders: where the code is

A map of personal reminders on the server, the web and Android. [The index](README.md) says how
paths are shortened.

Decision: ADR 0021, which also covers recovery, delivery and compatibility.

## On the server

Personal time reminders (ADR 0021) sync as `reminders` behind the `reminders` capability. The key
is user and task. A workspace-membership FK removes a departing member’s reminders. The shared
recurrence and Android alarm schedule are in `packages/shared/src/reminders.ts`. The server’s
`reminders/scheduler.ts` advances eligible rows before sending encrypted Web Push through
`push/webPush.ts`. Settings, subscriptions, VAPID keys and the derived fire instant stay on the
server.

## On the web

On the web (THR-222) `remindersCollection` syncs reminders behind the capability and
`lib/reminders.ts` sets, snoozes and clears them through the outbox. The task dock's bell opens
`ReminderPanel` (Catch's, with `DatePicker`, `TimePicker` and `TimeZonePicker`) as a `TaskPanel`,
`ReminderChip` sits under the title, and cards show a bell from `TaskRemindersContext`
(`Board/reminders.ts`). Settings → Notifications (`components/NotificationSettings`) turns Web
Push on per browser (`lib/push.ts`, which also unsubscribes on sign-out) and syncs the snooze
length and quick times (`lib/snooze.ts`, `lib/reminderSettings.ts`, which reports the device's
zone).

## Showing notifications

Settings → General picks the clock (`lib/clock.ts`). `sw.ts` shows pushes and opens the task on a
click (`lib/notifications.ts`, `lib/reminderNotifications.ts`); a push wears the app icon chosen
in Settings → General, which `useApplyAppIcon` keeps in the Cache API for the worker
(`rememberNotificationIcon`). Native reminders tint Throw's mark with the chosen icon's accent
(`AppIcons.selectedIndex`); a shade that shows app icons draws the APK's manifest icon, which is
Stable's on stable and preview builds (as in Catch) and Dev's on dev.

## On Android

On Android (THR-223), `lib/nativeReminders.ts` hands `ReminderAlarms` sixteen wall times per
reminder after local hydration. `ReminderReceiver` rings offline, reschedules after boot and
handles Snooze and Done (dismiss this occurrence). `ReminderRefreshService` refreshes the active
account hourly. The outbox or the job's `PUT /api/reminders/:taskId/snooze` settles a pending
snooze. Account changes clear native alarms and the token.
