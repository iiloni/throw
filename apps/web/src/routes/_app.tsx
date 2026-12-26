import { createFileRoute, redirect, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { AppShell } from '@/components/AppShell/AppShell';
import { drag, isPrimed } from '@/components/Board/drag';
import { board, useScrollbarSetting } from '@/components/Board/state';
import { GpuWarmup } from '@/components/GpuWarmup/GpuWarmup';
import { MediaViewerHost } from '@/components/MediaViewer/MediaViewer';
import { ProjectIconsProvider } from '@/components/ProjectIcon/ProjectIconsProvider';
import { TaskReferencesProvider } from '@/components/TaskReferences/TaskReferences';
import { arrivedBySwitching, followAccountChanges } from '@/lib/accounts';
import { watchAttachments } from '@/lib/attachments';
import { getAuthToken, getSignedInUser } from '@/lib/auth';
import { focusComment } from '@/lib/commentFocus';
import { useRemindersSupport } from '@/lib/compatibility';
import { watchIncomingShares } from '@/lib/incomingShares';
import { watchNativeReminders } from '@/lib/nativeReminders';
import { watchNotificationSettings } from '@/lib/notificationSettings';
import { watchReminderNotifications, watchReminderSettings } from '@/lib/reminderNotifications';
import { watchScrollBounce } from '@/lib/scrollBounce';
import { needsServerUrl } from '@/lib/serverUrl';

export const Route = createFileRoute('/_app')({
  beforeLoad: ({ location }) => {
    const search = { redirect: location.href };
    if (needsServerUrl()) throw redirect({ to: '/setup', search });
    if (!getAuthToken()) throw redirect({ to: '/login', search });
  },
  component: App,
});

/** A held, dragged or keyboard-carried card moves its column itself; the edge takes no bounce. */
const cardHeld = () => drag.get() !== null || isPrimed() || board.get().carrying !== null;

function App() {
  useEffect(() => watchScrollBounce({ held: cardHeld }), []);
  useScrollbarSetting();
  // A tab whose account signs out elsewhere moves on to another (ADR 0016).
  useEffect(followAccountChanges, []);
  useEffect(() => {
    // The pages look much the same for every account, so a switch says whose they are now.
    const user = getSignedInUser();
    if (user && arrivedBySwitching()) toast(`Switched to ${user.name || user.email}`);
  }, []);
  // Files on their way to the server (ADR 0025).
  useEffect(watchAttachments, []);
  // What other apps shared, for the shell to open in the capture window (ADR 0026).
  useEffect(watchIncomingShares, []);
  // Reminders (ADR 0021): this browser's push subscription, the device's zone and the user's
  // quick times stay current, and a tapped notification (a reminder's or, ADR 0023, activity's)
  // opens its task.
  useEffect(watchReminderSettings, []);
  // Activity settings (ADR 0023) stay current, so notification reads follow the user's choice.
  useEffect(watchNotificationSettings, []);
  const reminders = useRemindersSupport();
  useEffect(() => watchNativeReminders(reminders), [reminders]);
  const navigate = useNavigate();
  useEffect(
    () =>
      watchReminderNotifications((task, commentId) => {
        // Asked before the task opens, so its timeline finds the comment as it mounts.
        if (commentId) focusComment(task.id, commentId);
        void navigate({
          to: '/w/$workspaceId/p/$projectId',
          params: { workspaceId: task.workspaceId, projectId: task.projectId },
          search: { view: 'board', task: task.id },
        });
      }),
    [navigate],
  );
  // A task opened from its link has drawn everything the warmup would.
  const taskOpen = useRouterState({
    select: (state) => Boolean((state.location.search as { task?: unknown }).task),
  });
  return (
    <>
      {/* Task references (`#KEY-N`) resolve against the signed-in user's synced tasks. */}
      <TaskReferencesProvider>
        {/* Uploaded project icons, synced to this account's device store (THR-189). */}
        <ProjectIconsProvider>
          <AppShell />
        </ProjectIconsProvider>
      </TaskReferencesProvider>
      <MediaViewerHost />
      <GpuWarmup skip={taskOpen} />
    </>
  );
}
