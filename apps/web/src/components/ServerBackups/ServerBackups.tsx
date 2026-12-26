import type { BackupItem, BackupKind, BackupOverview, BackupSchedule } from '@throw/shared';
import {
  CalendarClock,
  Download,
  Ellipsis,
  FileUp,
  HardDriveDownload,
  History,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { IconButton } from '@/components/IconButton/IconButton';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { BackupRequestError, serverBackups, useServerBackups } from '@/lib/serverBackups';

const numbers = new Intl.NumberFormat();

const KIND_LABELS: Record<BackupKind, string> = {
  manual: 'Made by hand',
  scheduled: 'Scheduled',
  update: 'Before an update',
  'pre-restore': 'Before a restore',
  upload: 'Uploaded',
};

function formatSize(bytes: number) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const count = (value: number, one: string, many: string) =>
  `${numbers.format(value)} ${value === 1 ? one : many}`;

const made = (backup: BackupItem) => formatDateTime(new Date(backup.createdAt));

function contents(backup: BackupItem) {
  return [
    KIND_LABELS[backup.kind],
    formatSize(backup.size),
    count(backup.tasks, 'task', 'tasks'),
  ].join(' · ');
}

const message = (error: unknown) =>
  error instanceof BackupRequestError ? error.message : 'The server could not be reached.';

/**
 * Backups of the whole server, for its admins (Settings > Admin > Backups): make one,
 * download, upload and restore them, and set the daily schedule.
 */
export function ServerBackups({ onAccessDenied }: { onAccessDenied: () => void }) {
  const { state, refresh, expectRestore } = useServerBackups(onAccessDenied);
  const input = useRef<HTMLInputElement>(null);
  const [starting, setStarting] = useState(false);
  const [uploading, setUploading] = useState<{ name: string; sent: number; total: number } | null>(
    null,
  );
  const [restoring, setRestoring] = useState<BackupItem | null>(null);
  const [deleting, setDeleting] = useState<BackupItem | null>(null);
  const closeRestore = () => setRestoring(null);
  const closeDelete = () => setDeleting(null);

  const overview = state.status === 'ready' ? state.overview : null;
  useAnnounceResults(overview);

  if (state.status === 'restoring') {
    return (
      <SettingsSection title="Server backups">
        <ProgressRow label="Restoring the backup" done={0} total={null}>
          <p>Throw is unavailable on every device until this finishes.</p>
        </ProgressRow>
      </SettingsSection>
    );
  }
  if (!overview) {
    return (
      <SettingsSection title="Server backups">
        {state.status === 'loading' ? (
          <p role="status" className="px-4 py-8 text-center text-muted-foreground text-sm">
            Loading backups…
          </p>
        ) : (
          <SettingsRow
            label="Could not load backups"
            description="Check your connection and try again"
          >
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              onClick={() => void refresh()}
            >
              Retry
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>
    );
  }

  const busy = overview.running !== null || starting || uploading !== null;

  async function backUp() {
    setStarting(true);
    try {
      await serverBackups.create();
    } catch (error) {
      toast.error('Could not start the backup', { description: message(error) });
    } finally {
      await refresh();
      setStarting(false);
    }
  }

  async function upload(file: File) {
    setUploading({ name: file.name, sent: 0, total: file.size });
    try {
      const added = await serverBackups.upload(file, (sent, total) =>
        setUploading({ name: file.name, sent, total }),
      );
      toast.success('Backup added', {
        description: `From ${made(added)}. Restore it from the list.`,
      });
    } catch (error) {
      toast.error('Could not add the backup', { description: message(error) });
    } finally {
      setUploading(null);
      await refresh();
    }
  }

  async function restore(backup: BackupItem) {
    setRestoring(null);
    try {
      await serverBackups.restore(backup.name);
      expectRestore();
    } catch (error) {
      toast.error('Could not restore the backup', { description: message(error) });
      await refresh();
    }
  }

  async function remove(backup: BackupItem) {
    setDeleting(null);
    try {
      await serverBackups.remove(backup.name);
    } catch (error) {
      toast.error('Could not delete the backup', { description: message(error) });
    }
    await refresh();
  }

  async function download(backup: BackupItem) {
    try {
      await serverBackups.download(backup.name);
    } catch (error) {
      toast.error('Could not download the backup', { description: message(error) });
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Server backups"
        description={<Destination destination={overview.destination} />}
      >
        <SettingsRow
          icon={HardDriveDownload}
          label="Back up this server"
          description="Every account, project and task"
        >
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            aria-label="Back up now"
            disabled={busy}
            onClick={() => void backUp()}
          >
            Back up
          </Button>
        </SettingsRow>
        {overview.running?.kind === 'backup' && (
          <ProgressRow label="Backing up" done={0} total={null}>
            <p>You can leave this page; the backup keeps going.</p>
          </ProgressRow>
        )}
        <SettingsRow
          icon={FileUp}
          label="Add a backup file"
          description="To restore one kept somewhere else"
        >
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full"
            aria-label="Add a backup file"
            disabled={busy}
            onClick={() => input.current?.click()}
          >
            Choose
          </Button>
          <input
            ref={input}
            type="file"
            accept=".zip,application/zip"
            hidden
            disabled={busy}
            aria-label="Backup file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Lets the same file be chosen again after a failed upload.
              event.target.value = '';
              if (file) void upload(file);
            }}
          />
        </SettingsRow>
        {uploading && (
          <ProgressRow
            label={`Uploading ${uploading.name}`}
            done={uploading.sent}
            total={uploading.total}
          >
            <p>
              {uploading.sent < uploading.total
                ? `${formatSize(uploading.sent)} of ${formatSize(uploading.total)}`
                : 'Checking every file in it…'}
            </p>
          </ProgressRow>
        )}
        {overview.backups.length === 0 && (
          <p className="px-4 py-3.5 text-muted-foreground text-sm">No backups yet.</p>
        )}
        {overview.backups.map((backup) => (
          <div key={backup.name} className="flex min-h-14 items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-medium">{made(backup)}</p>
              <p className="text-muted-foreground text-sm">{contents(backup)}</p>
              {backup.problem && <p className="text-destructive text-sm">{backup.problem}</p>}
            </div>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <IconButton label={`Manage the backup from ${made(backup)}`}>
                  <Ellipsis />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void download(backup)}>
                  <Download />
                  Download
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={busy || backup.problem !== null}
                  onSelect={() => setRestoring(backup)}
                >
                  <History />
                  Restore
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={busy}
                  onSelect={() => setDeleting(backup)}
                >
                  <Trash2 />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))}
      </SettingsSection>

      <Schedule schedule={overview.schedule} onSaved={refresh} />

      <ManagementSurface
        open={restoring !== null}
        title="Restore this backup?"
        onClose={closeRestore}
      >
        <p className="mb-3 text-muted-foreground text-sm">
          The server goes back to {restoring && made(restoring)} for everyone: tasks, accounts and
          passwords. Changes made since then are lost, on every device.
        </p>
        <ul className="mb-5 flex list-disc flex-col gap-1 pl-5 text-muted-foreground text-sm">
          <li>Throw is unavailable while it restores, then every device syncs again.</li>
          <li>The database as it is now is kept as a backup, to undo this with.</li>
          <li>
            Everyone else has to sign in again, and so do you if this backup is from before your
            account.
          </li>
        </ul>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" className="rounded-full" onClick={closeRestore}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="rounded-full"
            onClick={() => restoring && void restore(restoring)}
          >
            Restore
          </Button>
        </div>
      </ManagementSurface>

      <ManagementSurface open={deleting !== null} title="Delete this backup?" onClose={closeDelete}>
        <p className="mb-5 text-muted-foreground text-sm">
          The backup from {deleting && made(deleting)} is removed from the server. Copies you
          downloaded are not affected.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" className="rounded-full" onClick={closeDelete}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="rounded-full"
            onClick={() => deleting && void remove(deleting)}
          >
            Delete
          </Button>
        </div>
      </ManagementSurface>
    </div>
  );
}

/** Says how a backup or restore went when it ends while the page is open. */
function useAnnounceResults(overview: BackupOverview | null) {
  // Results from before the page opened were announced then, or to someone else.
  const seen = useRef<{ backup: string | null; restore: string | null } | null>(null);
  useEffect(() => {
    if (!overview) return;
    const backup = overview.lastBackup;
    const restore = overview.lastRestore;
    const before = seen.current;
    seen.current = { backup: backup?.finishedAt ?? null, restore: restore?.finishedAt ?? null };
    if (!before) return;

    if (backup && backup.finishedAt !== before.backup) {
      if (backup.error) toast.error('The backup failed', { description: backup.error });
      else {
        toast.success('Backup saved on the server');
      }
    }
    if (restore && restore.finishedAt !== before.restore) {
      if (restore.error) {
        toast.error('The restore failed', {
          description: `${restore.error} Nothing was changed.`,
        });
      } else {
        toast.success('Server restored', {
          description: 'Every device syncs again on its own.',
        });
      }
    }
  }, [overview]);
}

function Destination({ destination }: { destination: BackupOverview['destination'] }) {
  if (!destination.persistent) {
    return (
      <span className="text-destructive">
        Backups are kept inside the server’s container and are deleted when it is updated. Download
        them, and mount a volume at /data/backups.
      </span>
    );
  }
  const free =
    destination.freeBytes === null
      ? 'The server cannot write to its backups directory.'
      : `${formatSize(destination.freeBytes)} free for backups.`;
  return (
    <>
      {free}
      {destination.sameDiskAsData &&
        ' Verify that backups are on a separate disk, and keep copies off this server.'}
    </>
  );
}

function Schedule({
  schedule,
  onSaved,
}: {
  schedule: BackupSchedule;
  onSaved: () => Promise<void>;
}) {
  // Edited here and saved as a whole, one save after another. Until all are done the server's
  // answers may be from before them.
  const [draft, setDraft] = useState(schedule);
  const newest = useRef({ draft, save: 0, saved: Promise.resolve() }).current;
  /** The save that the server's answer is newer than. State, so that it never overtakes the answer. */
  const [settled, setSettled] = useState(0);
  function show(next: BackupSchedule) {
    newest.draft = next;
    setDraft(next);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: only an answer from after the last save resets the draft.
  useEffect(() => {
    if (newest.save === settled) show(schedule);
  }, [schedule, settled]);

  async function save(change: Partial<BackupSchedule>) {
    // A time entered or turned on here means this device's time zone. Another change keeps
    // the zone the time was set in, which may be another admin's.
    const from = newest.draft;
    const timing = change.time !== undefined || (change.enabled && !from.enabled);
    const timeZone = timing ? new Intl.DateTimeFormat().resolvedOptions().timeZone : from.timeZone;
    const next = { ...from, ...change, timeZone };
    show(next);
    newest.save += 1;
    const { save } = newest;
    newest.saved = newest.saved
      .then(() => serverBackups.saveSchedule(next))
      .then(
        () => {},
        (error: unknown) => {
          toast.error('Could not save the schedule', { description: message(error) });
        },
      );
    await newest.saved;
    if (save === newest.save) await onSaved();
    // Another may have been made meanwhile. It does not wait for this one's answer: whoever left
    // the page now would lose it.
    if (save === newest.save) setSettled(save);
  }

  return (
    <SettingsSection
      title="Automatic backups"
      description="Only scheduled backups are removed to make room for new ones. The server also backs up its database before each update."
    >
      <SettingsRow
        icon={CalendarClock}
        label="Back up every day"
        description={draft.enabled ? `At ${timeOfDay(draft.time)}, ${draft.timeZone} time` : 'Off'}
      >
        <Switch
          aria-label="Back up every day"
          checked={draft.enabled}
          onCheckedChange={(enabled) => {
            void save({ enabled });
          }}
        />
      </SettingsRow>
      {draft.enabled && (
        <>
          <SettingsRow label="Time">
            <TimeField value={draft.time} onCommit={(time) => void save({ time })} />
          </SettingsRow>
          <SettingsRow label="Backups to keep" description="Older scheduled ones are removed">
            <KeepInput value={draft.keep} onCommit={(keep) => void save({ keep })} />
          </SettingsRow>
        </>
      )}
    </SettingsSection>
  );
}

const formatDateTime = (date: Date) => date.toLocaleString();
const timeOfDay = (time: string) => time;
function TimeField({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  return (
    <Input
      type="time"
      aria-label="Backup time"
      className="w-32"
      defaultValue={value}
      key={value}
      onBlur={(event) => {
        const time = event.target.value;
        if (time !== value && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) onCommit(time);
      }}
    />
  );
}
function ProgressRow({
  label,
  children,
}: {
  label: string;
  done: number;
  total: number | null;
  children: React.ReactNode;
}) {
  return (
    <div role="status" className="px-4 py-3 text-sm">
      <p className="font-medium">{label}…</p>
      {children}
    </div>
  );
}

/** Saves once a whole number has been entered, so the field can be emptied on the way to one. */
function KeepInput({ value, onCommit }: { value: number; onCommit: (value: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);

  function commit() {
    const keep = Number(text);
    if (Number.isInteger(keep) && keep >= 1 && keep <= 365) {
      if (keep !== value) onCommit(keep);
    } else setText(String(value));
  }

  return (
    <Input
      type="number"
      inputMode="numeric"
      min={1}
      max={365}
      aria-label="Backups to keep"
      className="w-20"
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}
