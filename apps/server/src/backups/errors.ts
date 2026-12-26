/** A failure with a message meant for the admin: a damaged archive, a full disk, a busy server. */
export class BackupError extends Error {}

/** A command that failed, with its exit code. */
export class CommandError extends BackupError {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

/** A restore that failed while it replaced the rows, all of which are back as they were. */
export class RolledBackError extends BackupError {}

/** Something that would fill the disk. */
export class NoRoomError extends BackupError {}
