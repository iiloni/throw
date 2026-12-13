import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushState } from '@/lib/push';
import { setSnoozeMinutes, snoozeMinutes } from '@/lib/snooze';
import { NotificationSettings } from './NotificationSettings';

const push = vi.hoisted(() => ({
  state: 'off' as PushState,
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  sendTestPush: vi.fn(),
  refreshPushState: vi.fn(),
}));

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/auth', () => ({ getSignedInUser: () => ({ id: 'user-1' }) }));
vi.mock('@/lib/push', () => ({
  usePushState: () => push.state,
  refreshPushState: push.refreshPushState,
  enablePush: push.enablePush,
  disablePush: push.disablePush,
  sendTestPush: push.sendTestPush,
}));
const server = vi.hoisted(() => ({ notifications: false }));
vi.mock('@/lib/compatibility', () => ({
  useNotificationsSupport: () => server.notifications,
}));
vi.mock('./ActivitySettings', () => ({
  ActivitySettings: () => <section aria-label="Activity settings" />,
}));
const reminders = vi.hoisted(() => ({ setTimes: vi.fn() }));
vi.mock('@/lib/reminderFormat', () => ({ formatTimeOfDay: (time: string) => time }));
vi.mock('@/lib/reminderSettings', async () => {
  const { useState } = await import('react');
  return {
    useReminderTimes: () => {
      const [times, set] = useState({ morning: '08:00', afternoon: '13:00', evening: '18:00' });
      return [
        times,
        (next: typeof times) => {
          reminders.setTimes(next);
          set(next);
        },
      ];
    },
  };
});

beforeEach(() => {
  push.state = 'off';
  push.enablePush.mockReset().mockImplementation(async () => {
    push.state = 'on';
  });
  push.disablePush.mockReset().mockImplementation(async () => {
    push.state = 'off';
  });
  push.sendTestPush.mockReset().mockResolvedValue(undefined);
  push.refreshPushState.mockReset().mockResolvedValue(undefined);
  toast.mockReset();
  toast.error.mockReset();
  reminders.setTimes.mockReset();
  server.notifications = false;
});

describe('NotificationSettings', () => {
  it('turns notifications on for this browser', async () => {
    render(<NotificationSettings />);
    const toggle = screen.getByRole('switch', { name: 'Reminder notifications' });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(push.enablePush).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('turns them off and offers a test while they are on', async () => {
    push.state = 'on';
    render(<NotificationSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(push.sendTestPush).toHaveBeenCalled());
    const toggle = screen.getByRole('switch', { name: 'Reminder notifications' });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(push.disablePush).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('shows activity settings only where the server keeps notifications', () => {
    const { unmount } = render(<NotificationSettings />);
    expect(screen.queryByRole('region', { name: 'Activity settings' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Reminder notifications' })).toBeInTheDocument();
    unmount();
    server.notifications = true;
    render(<NotificationSettings />);
    expect(screen.getByRole('region', { name: 'Activity settings' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Reminder notifications' })).toBeInTheDocument();
  });

  it('reads what the device allows when the page opens', () => {
    render(<NotificationSettings />);
    expect(push.refreshPushState).toHaveBeenCalledTimes(1);
  });

  it('says so and reads the state again when turning them on fails', async () => {
    push.enablePush.mockRejectedValue(new Error('No push service'));
    render(<NotificationSettings />);
    const toggle = screen.getByRole('switch', { name: 'Reminder notifications' });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Notifications could not be turned on', {
        description: 'No push service',
      }),
    );
    expect(push.refreshPushState).toHaveBeenCalledTimes(2);
    expect(toggle).not.toBeChecked();
  });

  it('says so when the test notification is not sent', async () => {
    push.state = 'on';
    push.sendTestPush.mockRejectedValue(new Error('The push service did not take it'));
    render(<NotificationSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('The test notification was not sent', {
        description: 'The push service did not take it',
      }),
    );
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ['needs-install', /add Throw to your Home Screen/],
    ['blocked', /Notifications are blocked/],
    ['unsupported', /cannot receive notifications/],
  ] as const)('explains why %s browsers cannot turn them on', (state, reason) => {
    push.state = state;
    render(<NotificationSettings />);
    expect(screen.queryByRole('switch', { name: 'Reminder notifications' })).toBeNull();
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it('changes how long Snooze puts a reminder off, from half an hour', () => {
    render(<NotificationSettings />);
    expect(screen.getByRole('button', { name: '30 min' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '15 min' }));
    expect(screen.getByRole('button', { name: '15 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(snoozeMinutes()).toBe(15);
    setSnoozeMinutes(30);
  });

  it('changes a quick time on the dial under its row, saving it once the dial closes', () => {
    render(<NotificationSettings />);
    const morning = screen.getByRole('button', { name: 'Morning time: 08:00' });
    fireEvent.click(morning);
    expect(morning).toHaveAttribute('aria-expanded', 'true');
    const dial = document.getElementById(
      morning.getAttribute('aria-controls') ?? '',
    ) as HTMLElement;
    const cell = (selector: string) => dial.querySelector(selector) as HTMLElement;
    if (cell('[data-period]')) fireEvent.click(cell('[data-period="AM"]'));
    fireEvent.click(cell('[data-hour="7"]'));
    fireEvent.click(cell('[data-minute="30"]'));
    expect(reminders.setTimes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(reminders.setTimes).toHaveBeenCalledWith({
      morning: '07:30',
      afternoon: '13:00',
      evening: '18:00',
    });
    expect(screen.getByRole('button', { name: 'Morning time: 07:30' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});
