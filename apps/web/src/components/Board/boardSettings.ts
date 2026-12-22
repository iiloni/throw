import { useCallback, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { preferenceSnapshot, watchPreferences, writePreference } from '@/lib/storage';

/**
 * How boards look and behave, as the person using them prefers, kept on the device (THR-299).
 * The settings stored under `throw-board-settings` are the default every board follows. A
 * project board can set any of them for itself under `throw-board-settings:<project id>`,
 * which holds only the settings it overrides; the workspace board always follows the default.
 */
const fields = {
  /** Name the priority zones in a column at rest. Off: they show only under a held card. */
  zoneLabels: z.boolean(),
  /** Mark a card's priority on the card itself. */
  cardPriority: z.boolean(),
  cardSize: z.boolean(),
  /** Zones and columns sit on a faint surface of their own. */
  surfaces: z.boolean(),
  /**
   * A column under a held card: `compact` folds every priority but one into rails, `full`
   * keeps the column's layout and dims the other priorities.
   */
  heldColumn: z.enum(['compact', 'full']),
  /**
   * Each of the backlog and closed rails: `sticky` keeps it at the window's edge with the
   * columns scrolling beneath, `bound` puts it at its end of the columns and scrolls it too.
   */
  backlogRail: z.enum(['sticky', 'bound']),
  closedRail: z.enum(['sticky', 'bound']),
  /**
   * Draw Catch's overlay scrollbars, everywhere in the app. Off, a faded edge is all that says
   * a list goes on.
   */
  scrollbars: z.boolean(),
  /** Subtasks as top-level cards in their own statuses, rather than with their parent. */
  subtasksAsCards: z.boolean(),
};

export const boardSettingsSchema = z.object({
  zoneLabels: fields.zoneLabels.default(false),
  cardPriority: fields.cardPriority.default(false),
  cardSize: fields.cardSize.default(false),
  surfaces: fields.surfaces.default(true),
  heldColumn: fields.heldColumn.default('compact'),
  backlogRail: fields.backlogRail.default('sticky'),
  closedRail: fields.closedRail.default('sticky'),
  scrollbars: fields.scrollbars.default(true),
  subtasksAsCards: fields.subtasksAsCards.default(false),
});
export type BoardSettings = z.infer<typeof boardSettingsSchema>;

export const DEFAULT_BOARD_SETTINGS: BoardSettings = boardSettingsSchema.parse({});

/**
 * The settings a board can set for itself: all of them but Scrollbars, which draws every
 * overlay scrollbar in the app (menus and Settings too), not one board's.
 */
export const BOARD_OVERRIDE_KEYS = [
  'subtasksAsCards',
  'zoneLabels',
  'cardPriority',
  'cardSize',
  'surfaces',
  'heldColumn',
  'backlogRail',
  'closedRail',
] as const satisfies readonly (keyof BoardSettings)[];
export type BoardOverrideKey = (typeof BOARD_OVERRIDE_KEYS)[number];
export type BoardOverrides = Partial<Pick<BoardSettings, BoardOverrideKey>>;

export const BOARD_SETTINGS_KEY = 'throw-board-settings';
export const boardOverridesKey = (boardId: string) => `${BOARD_SETTINGS_KEY}:${boardId}`;

export function isOverrideKey(key: string): key is BoardOverrideKey {
  return (BOARD_OVERRIDE_KEYS as readonly string[]).includes(key);
}

/**
 * A board's stored overrides, field by field: one that is unknown, invalid or from an older
 * build drops out alone, and the board follows the default for it.
 */
export function parseOverrides(value: unknown): BoardOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const overrides: Record<string, unknown> = {};
  for (const key of BOARD_OVERRIDE_KEYS) {
    if (!(key in value)) continue;
    const parsed = fields[key].safeParse((value as Record<string, unknown>)[key]);
    if (parsed.success) overrides[key] = parsed.data;
  }
  return overrides as BoardOverrides;
}

/** The settings a board shows: the default, with its own overrides laid over it. */
export function mergeSettings(defaults: BoardSettings, overrides: BoardOverrides): BoardSettings {
  return { ...defaults, ...parseOverrides(overrides) };
}

/**
 * The board whose overrides apply, or null for the default: a project board can set its own,
 * the workspace board (one with `members`) never does.
 */
export function overrideTarget(project: { id: string; members?: unknown } | undefined) {
  return project && project.members === undefined && project.id !== '' ? project.id : null;
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseDefaults(raw: string | null): BoardSettings {
  const parsed = boardSettingsSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : DEFAULT_BOARD_SETTINGS;
}

type Read = {
  defaultsRaw: string | null;
  overridesRaw: string | null;
  defaults: BoardSettings;
  overrides: BoardOverrides;
  settings: BoardSettings;
};

// Each board's last read, kept while its stored values are unchanged, so React sees one object.
const reads = new Map<string | null, Read>();

function read(boardId: string | null): Read {
  const defaultsRaw = preferenceSnapshot(BOARD_SETTINGS_KEY);
  const overridesRaw = boardId === null ? null : preferenceSnapshot(boardOverridesKey(boardId));
  const known = reads.get(boardId);
  if (known && known.defaultsRaw === defaultsRaw && known.overridesRaw === overridesRaw)
    return known;
  const defaults = known?.defaultsRaw === defaultsRaw ? known.defaults : parseDefaults(defaultsRaw);
  const overrides = parseOverrides(parseJson(overridesRaw));
  const next = {
    defaultsRaw,
    overridesRaw,
    defaults,
    overrides,
    settings: Object.keys(overrides).length === 0 ? defaults : { ...defaults, ...overrides },
  };
  reads.set(boardId, next);
  return next;
}

export const storedDefaults = () => read(null).defaults;
export const storedOverrides = (boardId: string | null) => read(boardId).overrides;
/** The settings a board shows, read outside React; null reads the default. */
export const effectiveSettings = (boardId: string | null) => read(boardId).settings;

/** Changes one setting of the default, which every board that does not set its own follows. */
export function setDefaultSetting<K extends keyof BoardSettings>(key: K, value: BoardSettings[K]) {
  writePreference(BOARD_SETTINGS_KEY, { ...storedDefaults(), [key]: value });
}

/**
 * Sets one setting for one board. It stays set for the board, even at the default's value,
 * until it is reset: the board keeps it when the default later changes.
 */
export function setBoardSetting<K extends BoardOverrideKey>(
  boardId: string,
  key: K,
  value: BoardSettings[K],
) {
  writePreference(boardOverridesKey(boardId), { ...storedOverrides(boardId), [key]: value });
}

/** Puts one setting of a board, or every one when no key is given, back on the default. */
export function resetBoardSetting(boardId: string, key?: BoardOverrideKey) {
  const overrides = storedOverrides(boardId);
  if (key !== undefined && !(key in overrides)) return;
  const next = key === undefined ? {} : { ...overrides };
  if (key !== undefined) delete next[key];
  writePreference(boardOverridesKey(boardId), next);
}

function useRead(boardId: string | null) {
  return useSyncExternalStore(
    watchPreferences,
    useCallback(() => read(boardId), [boardId]),
  );
}

/** The default settings, which Settings' General page and the workspace board edit. */
export function useDefaultBoardSettings() {
  return useRead(null).defaults;
}

/** A board's settings as shown, the default under its overrides, and which those are. */
export function useBoardSettingsOf(boardId: string | null) {
  const { settings, overrides, defaults } = useRead(boardId);
  return { settings, overrides, defaults };
}
