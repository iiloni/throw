import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type BackupSchedule, DEFAULT_BACKUP_SCHEDULE } from '@throw/shared';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { serverBackups, useServerBackups } from '@/lib/serverBackups';
import { ServerBackups } from './ServerBackups';

vi.mock('@/lib/serverBackups', () => ({
  useServerBackups: vi.fn(),
  serverBackups: {
    create: vi.fn().mockResolvedValue({}),
    saveSchedule: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
beforeEach(() => vi.clearAllMocks());

describe('backup settings', () => {
  it('shows the storage warning and starts a database backup', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useServerBackups).mockReturnValue({
      state: {
        status: 'ready',
        overview: {
          backups: [],
          destination: { freeBytes: 1000000, sameDiskAsData: true, persistent: true },
          schedule: DEFAULT_BACKUP_SCHEDULE,
          running: null,
          lastBackup: null,
          lastRestore: null,
        },
      },
      refresh,
      expectRestore: vi.fn(),
    });
    render(
      <TooltipProvider>
        <ServerBackups onAccessDenied={vi.fn()} />
      </TooltipProvider>,
    );
    expect(screen.getByText(/keep copies off this server/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back up now' }));
    expect(serverBackups.create).toHaveBeenCalledWith();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});

describe('the daily schedule', () => {
  const schedule = { enabled: true, time: '03:00', timeZone: 'Pacific/Chatham', keep: 7 };
  const here = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const ready = (changes: Partial<BackupSchedule> = {}) => ({
    status: 'ready' as const,
    overview: {
      backups: [],
      destination: { freeBytes: 1000000, sameDiskAsData: true, persistent: true },
      schedule: { ...schedule, ...changes },
      running: null,
      lastBackup: null,
      lastRestore: null,
    },
  });
  const page = () => (
    <TooltipProvider>
      <ServerBackups onAccessDenied={vi.fn()} />
    </TooltipProvider>
  );
  function show(changes: Partial<BackupSchedule> = {}) {
    const hook = { refresh: vi.fn().mockResolvedValue(undefined), expectRestore: vi.fn() };
    vi.mocked(useServerBackups).mockReturnValue({ ...hook, state: ready(changes) });
    const { rerender } = render(page());
    /** What the server answers next. */
    return (next: Partial<BackupSchedule> = {}) => {
      vi.mocked(useServerBackups).mockReturnValue({ ...hook, state: ready(next) });
      rerender(page());
    };
  }
  function enter(label: string, value: string) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.blur(screen.getByLabelText(label));
  }

  it('means this device’s time zone when it is turned on or given a time', async () => {
    const answer = show({ enabled: false });
    fireEvent.click(screen.getByRole('switch', { name: 'Back up every day' }));
    await waitFor(() =>
      expect(serverBackups.saveSchedule).toHaveBeenLastCalledWith({ ...schedule, timeZone: here }),
    );
    answer({ timeZone: 'Pacific/Chatham' });
    await screen.findByLabelText('Backup time');
    enter('Backup time', '04:00');
    await waitFor(() =>
      expect(serverBackups.saveSchedule).toHaveBeenLastCalledWith({
        ...schedule,
        time: '04:00',
        timeZone: here,
      }),
    );
  });

  it('keeps the time and its zone when the field is only passed through', () => {
    show();
    fireEvent.focus(screen.getByLabelText('Backup time'));
    fireEvent.blur(screen.getByLabelText('Backup time'));
    expect(serverBackups.saveSchedule).not.toHaveBeenCalled();
  });

  it('keeps the zone when only how many are kept changes', async () => {
    show();
    enter('Backups to keep', '9');
    await waitFor(() =>
      expect(serverBackups.saveSchedule).toHaveBeenLastCalledWith({ ...schedule, keep: 9 }),
    );
  });

  it('keeps a change that is being saved when the server answers from before it', async () => {
    let saved = () => {};
    vi.mocked(serverBackups.saveSchedule).mockReturnValueOnce(
      new Promise((resolve) => {
        saved = () => resolve({ ok: true });
      }),
    );
    const answer = show();
    enter('Backup time', '04:00');
    await waitFor(() => expect(serverBackups.saveSchedule).toHaveBeenCalledTimes(1));
    answer();
    enter('Backups to keep', '9');
    // The second waits for the first, and has its change too.
    expect(serverBackups.saveSchedule).toHaveBeenCalledTimes(1);
    saved();
    await waitFor(() =>
      expect(serverBackups.saveSchedule).toHaveBeenLastCalledWith(
        expect.objectContaining({ time: '04:00', keep: 9 }),
      ),
    );
  });

  it('keeps what is being typed when a save before it is done', async () => {
    // As the hook has it: its answer is on its way to the page when `refresh` is done.
    vi.mocked(useServerBackups).mockImplementation(() => {
      const [state, setState] = useState(ready({ enabled: false }));
      return { state, refresh: async () => setState(ready()), expectRestore: vi.fn() };
    });
    render(page());
    fireEvent.click(screen.getByRole('switch', { name: 'Back up every day' }));
    const keep = screen.getByLabelText('Backups to keep');
    fireEvent.change(keep, { target: { value: '9' } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(keep).toBeInTheDocument();
    expect(keep).toHaveValue(9);
  });
});
