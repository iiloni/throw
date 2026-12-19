import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { Popover } from 'radix-ui';
import { type ReactNode, useState } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { ScrollBox } from '@/components/ui/scroll-area';
import { haptics } from '@/lib/haptics';
import { useDesktop, useMedia } from '@/lib/media';
import { curves, springs } from '@/lib/motion';
import { useThemePreference } from '@/lib/theme';
import { cn } from '@/lib/utils';
import {
  type BoardOverrideKey,
  type BoardSettings,
  isOverrideKey,
  resetBoardSetting,
  setBoardSetting,
  setDefaultSetting,
  useBoardSettingsOf,
} from './boardSettings';
import { useSettingsTarget } from './state';

export function Row({
  label,
  hint,
  caption,
  children,
}: {
  label: string;
  hint?: string;
  /** A line under the hint, such as whether a board's setting follows the default. */
  caption?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-4 py-1.5">
      <div className="min-w-0 flex-1">
        <p className="font-medium text-sm">{label}</p>
        {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
        {caption}
      </div>
      {children}
    </div>
  );
}

export function Switch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => {
        haptics.toggle();
        onChange(!checked);
      }}
      className={cn(
        'flex h-7 w-12 shrink-0 items-center rounded-full p-0.5 outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
        checked ? 'justify-end bg-brand' : 'justify-start bg-foreground/15',
      )}
    >
      <motion.span
        layout
        transition={springs.snappy}
        className="size-6 rounded-full bg-card shadow-sm"
      />
    </button>
  );
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  wide = false,
}: {
  label: string;
  value: T;
  options: [value: T, label: string][];
  onChange: (value: T) => void;
  /** Fills the width, each option an equal share. */
  wide?: boolean;
}) {
  return (
    <fieldset
      aria-label={label}
      className={cn(
        'flex shrink-0 gap-1 rounded-xl bg-foreground/[0.06] p-1',
        wide && 'grid auto-cols-fr grid-flow-col',
      )}
    >
      {options.map(([option, name]) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === value}
          onClick={() => {
            if (option === value) return;
            haptics.selection();
            onChange(option);
          }}
          className={cn(
            'rounded-lg px-3 text-xs outline-none transition-colors',
            wide ? 'h-9 text-sm' : 'h-8',
            'focus-visible:ring-[3px] focus-visible:ring-ring/60',
            option === value
              ? 'segment-chosen font-medium text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {name}
        </button>
      ))}
    </fieldset>
  );
}

/** Board preferences and, in the prototype, the mock data reset. */
export function BoardSettingsContent({
  onReset,
  crossBoard = false,
}: {
  onReset?: () => void;
  crossBoard?: boolean;
}) {
  return (
    <>
      <BoardSettingsControls crossBoard={crossBoard} />
      {onReset && (
        <button
          type="button"
          onClick={onReset}
          className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-foreground/[0.06] font-medium text-sm outline-none hover:bg-foreground/[0.1] focus-visible:ring-[3px] focus-visible:ring-ring/60"
        >
          <RotateCcw aria-hidden className="size-4" />
          Reset the mock data
        </button>
      )}
    </>
  );
}

/**
 * Board preferences in the dev-only `/prototype/board` desktop frame. The app's own boards
 * expose the same controls in Settings -> General. The panel is held to the window and scrolls
 * inside it, so a short window never cuts it off.
 */
export function BoardSettingsPanel({
  onReset,
  crossBoard = false,
}: {
  onReset?: () => void;
  /** The workspace board has no status columns or side rails, so their settings stay away. */
  crossBoard?: boolean;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <IconButton label="Board settings" tooltip className="size-10">
          <SlidersHorizontal />
        </IconButton>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="right"
          align="end"
          sideOffset={10}
          collisionPadding={12}
          aria-label="Board settings"
          className="shell-menu glass-thick z-50 flex w-[22rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-3xl outline-none"
        >
          <ScrollBox
            className="max-h-[var(--radix-popover-content-available-height)] [--scrollbar-inset:1rem]"
            viewportClassName="px-5 py-4"
          >
            <h2 className="pb-1 font-display font-semibold text-lg tracking-[-0.01em]">Board</h2>
            <BoardSettingsContent onReset={onReset} crossBoard={crossBoard} />
          </ScrollBox>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Where a board's settings surface writes: `board` sets the board's own values, each kept
 * until reset; `default` edits the default every board without its own follows.
 */
export type SettingsScope = 'board' | 'default';

/** Whether a setting follows the default, is set for the board, or (editing the default) is set by the board. */
export type SettingSource = 'default' | 'board' | 'board-owns';

/**
 * Reads and writes board settings for a scope. `boardId` is the project board whose own
 * settings apply, or null where only the default does (the workspace board, Settings).
 */
export function useSettingsEditor(boardId: string | null, scope: SettingsScope) {
  const { settings, overrides, defaults } = useBoardSettingsOf(boardId);
  const own = boardId !== null && scope === 'board';
  return {
    /** Whether this editor writes a board's own settings. */
    own,
    /** How many settings the board sets for itself. */
    overridden: boardId === null ? 0 : Object.keys(overrides).length,
    value: <K extends keyof BoardSettings>(key: K): BoardSettings[K] =>
      own ? settings[key] : defaults[key],
    source: (key: keyof BoardSettings): SettingSource | null => {
      if (boardId === null || !isOverrideKey(key)) return null;
      if (!(key in overrides)) return own ? 'default' : null;
      return own ? 'board' : 'board-owns';
    },
    set: <K extends keyof BoardSettings>(key: K, value: BoardSettings[K]) => {
      if (own && boardId !== null && isOverrideKey(key))
        setBoardSetting(boardId, key as BoardOverrideKey, value as BoardSettings[BoardOverrideKey]);
      else setDefaultSetting(key, value);
    },
    reset: (key?: BoardOverrideKey) => {
      if (boardId !== null) resetBoardSetting(boardId, key);
    },
  };
}
type SettingsEditor = ReturnType<typeof useSettingsEditor>;

export type BoardToggle = {
  key: keyof BoardSettings;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  source: SettingSource | null;
};

/**
 * The board's on/off preferences that this device can show: the panel's switches, and the
 * quick toggles a right click on the rail's Settings offers. Scrollbars, which no board sets
 * for itself, is left out of a board's own settings (`appWide` adds it back, editing the default).
 */
export function useBoardToggles(
  editor: SettingsEditor,
  { appWide = !editor.own }: { appWide?: boolean } = {},
): BoardToggle[] {
  // Columns and side rails are desktop layout; a phone has neither to change.
  const phone = !useDesktop();
  // ScrollBar hides itself on coarse pointers (`pointer-coarse:hidden`), so this toggle would be a no-op there.
  const coarsePointer = useMedia('(pointer: coarse)');
  const toggle = (
    key: 'subtasksAsCards' | 'zoneLabels' | 'cardPriority' | 'cardSize' | 'surfaces' | 'scrollbars',
    label: string,
    hint?: string,
  ): BoardToggle => ({
    key,
    label,
    hint,
    checked: editor.value(key),
    onChange: (value) => editor.set(key, value),
    source: editor.source(key),
  });
  return [
    toggle('subtasksAsCards', 'Subtasks as cards'),
    toggle('zoneLabels', 'Priority labels', 'Name each priority zone in a column.'),
    toggle('cardPriority', 'Priority on cards', 'Mark cards that are not the default priority.'),
    toggle('cardSize', 'Size on cards', 'Show the size on cards that have one.'),
    ...(phone ? [] : [toggle('surfaces', 'Column backgrounds')]),
    ...(coarsePointer || !appWide
      ? []
      : [toggle('scrollbars', 'Scrollbars', 'Off, a faded edge shows where a list goes on.')]),
  ];
}

/**
 * Whether a board's setting follows the default or is its own, with its reset; editing the
 * default, it marks the settings this board sets for itself, which a change here leaves alone.
 */
function SourceCaption({
  source,
  label,
  onReset,
}: {
  source: SettingSource | null;
  label: string;
  onReset: () => void;
}) {
  const reduced = useReducedMotion();
  if (source === null) return null;
  return (
    <motion.p
      key={source}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={reduced ? curves.fade : curves.enter}
      data-setting-source={source}
      className="flex min-h-6 items-center gap-1.5 text-xs"
    >
      {source === 'default' && <span className="text-muted-foreground">Follows the default</span>}
      {source === 'board-owns' && (
        <span className="text-muted-foreground">This board sets its own</span>
      )}
      {source === 'board' && (
        <>
          <span className="font-medium text-[var(--brand-link)]">Set for this board</span>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <button
            type="button"
            aria-label={`Reset ${label} to the default`}
            onClick={() => {
              haptics.selection();
              onReset();
            }}
            // A small word with a full finger's reach around it.
            className="relative rounded-md px-1 font-medium text-foreground underline-offset-2 outline-none after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/60"
          >
            Reset
          </button>
        </>
      )}
    </motion.p>
  );
}

/**
 * Board settings. On a project board they open on the board's own (`This board`), where each
 * row says whether it follows the default and resets alone, and `Default` beside it edits the
 * default; on the workspace board and in Settings they edit the default.
 */
export function BoardSettingsControls({
  includeTheme = true,
  crossBoard = false,
  boardId: given,
}: {
  includeTheme?: boolean;
  crossBoard?: boolean;
  /**
   * The project board edited: by default the board on screen, as `useBoardSettings` reads it;
   * null edits the default alone (Settings' General page), whatever board was last shown.
   */
  boardId?: string | null;
}) {
  const shown = useSettingsTarget();
  const boardId = given === undefined ? shown : given;
  const [chosen, setScope] = useState<SettingsScope>('board');
  const scope = boardId === null ? 'default' : chosen;
  const editor = useSettingsEditor(boardId, scope);
  const [theme, setTheme] = useThemePreference();
  const phone = !useDesktop();
  const toggles = useBoardToggles(editor);
  const row = (key: keyof BoardSettings, label: string) => ({
    label,
    caption: (
      <SourceCaption
        source={editor.source(key)}
        label={label}
        onReset={() => isOverrideKey(key) && editor.reset(key)}
      />
    ),
  });
  return (
    <>
      {boardId !== null && (
        <div className="flex flex-col gap-1.5 pt-1 pb-2">
          <Segmented
            label="Settings for"
            value={scope}
            options={[
              ['board', 'This board'],
              ['default', 'Default'],
            ]}
            onChange={setScope}
            wide
          />
          <p className="px-1 text-muted-foreground text-xs">
            {scope === 'board'
              ? 'A change here applies to this board only.'
              : 'Every board follows these unless it sets its own.'}
          </p>
        </div>
      )}
      {toggles.map(({ key, label, hint, checked, onChange }) => (
        <Row key={key} hint={hint} {...row(key, label)}>
          <Switch label={label} checked={checked} onChange={onChange} />
        </Row>
      ))}
      {!crossBoard && (
        <>
          <Row
            hint="Compact folds the other priorities away. Full keeps the column as it is."
            {...row('heldColumn', 'Holding a card')}
          >
            <Segmented
              label="Holding a card"
              value={editor.value('heldColumn')}
              options={[
                ['compact', 'Compact'],
                ['full', 'Full'],
              ]}
              onChange={(value) => editor.set('heldColumn', value)}
            />
          </Row>
          {!phone &&
            (
              [
                ['backlogRail', 'Backlog'],
                ['closedRail', 'Closed'],
              ] as const
            ).map(([key, label]) => (
              <Row
                key={key}
                hint="Sticky stays at the window's edge. With board scrolls with the columns."
                {...row(key, label)}
              >
                <Segmented
                  label={label}
                  value={editor.value(key)}
                  options={[
                    ['sticky', 'Sticky'],
                    ['bound', 'With board'],
                  ]}
                  onChange={(value) => editor.set(key, value)}
                />
              </Row>
            ))}
        </>
      )}
      {editor.own && editor.overridden > 0 && (
        <button
          type="button"
          onClick={() => {
            haptics.selection();
            editor.reset();
          }}
          className="mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-foreground/[0.06] font-medium text-sm outline-none hover:bg-foreground/[0.1] focus-visible:ring-[3px] focus-visible:ring-ring/60"
        >
          <RotateCcw aria-hidden className="size-4" />
          Reset this board to the default
        </button>
      )}
      {includeTheme && (
        <Row label="Theme">
          <Segmented
            label="Theme"
            value={theme}
            options={[
              ['system', 'System'],
              ['light', 'Light'],
              ['dark', 'Dark'],
            ]}
            onChange={setTheme}
          />
        </Row>
      )}
    </>
  );
}
