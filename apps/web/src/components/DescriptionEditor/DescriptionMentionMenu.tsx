import { SuggestionMenu } from '@blocknote/core/extensions';
import {
  SuggestionMenuController,
  type SuggestionMenuProps,
  useBlockNoteEditor,
} from '@blocknote/react';
import { canStartMention, type Mentionable, mentionHref, mentionText } from '@throw/shared';
import { UserRound } from 'lucide-react';
import type { Transaction } from 'prosemirror-state';
import { useCallback, useEffect, useRef } from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { mentionSuggestions } from '@/lib/mentionSuggestions';
import { suggestionMenuFloatingOptions } from './DescriptionSlashMenu';

// `@` starts a mention only where one could stand: not inside a word, an address or code.
function shouldOpen(tr: Transaction) {
  const { $from } = tr.selection;
  if ($from.marks().some((mark) => mark.type.spec.code || mark.type.name === 'link')) return false;
  return canStartMention($from.parent.textBetween(0, $from.parentOffset, undefined, '￼'));
}

/**
 * Typing `@` in a comment offers the workspace's members and agents, and picking one writes a
 * mention of them: `@Name`, linked to who it names (`mentionLink` in `@throw/shared`). A query
 * nothing matches closes the menu, so Enter is never kept from the text.
 */
export function DescriptionMentionMenu({ mentionables }: { mentionables: readonly Mentionable[] }) {
  const editor = useBlockNoteEditor();
  const getItems = useCallback(
    async (query: string) => mentionSuggestions(mentionables, query),
    [mentionables],
  );
  const insert = useCallback(
    (item: Mentionable) => {
      editor.insertInlineContent([
        { type: 'link', href: mentionHref(item), content: mentionText(item.name) },
        ' ',
      ]);
    },
    [editor],
  );
  return (
    <SuggestionMenuController
      triggerCharacter="@"
      shouldOpen={shouldOpen}
      getItems={getItems}
      onItemClick={insert}
      suggestionMenuComponent={MentionSuggestionMenu}
      floatingUIOptions={suggestionMenuFloatingOptions}
    />
  );
}

function MentionSuggestionMenu({
  items,
  loadingState,
  selectedIndex,
  onItemClick,
}: SuggestionMenuProps<Mentionable>) {
  const editor = useBlockNoteEditor();
  const empty = loadingState === 'loaded' && items.length === 0;
  useEffect(() => {
    if (empty) editor.getExtension(SuggestionMenu)?.closeMenu();
  }, [editor, empty]);
  if (items.length === 0) return null;
  return (
    <div
      id="bn-suggestion-menu"
      role="listbox"
      aria-label="Mention"
      className="bn-suggestion-menu z-50 w-[min(18rem,calc(100vw-2rem))] overflow-y-auto overflow-x-hidden rounded-md bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
    >
      {items.map((item, index) => (
        <MentionSuggestion
          key={`${item.kind}:${item.id}`}
          item={item}
          index={index}
          selected={index === selectedIndex}
          onPick={() => onItemClick?.(item)}
        />
      ))}
    </div>
  );
}

function MentionSuggestion({
  item,
  index,
  selected,
  onPick,
}: {
  item: Mentionable;
  index: number;
  selected: boolean;
  onPick(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  return (
    // The editor keeps focus and drives the list from its keys, as BlockNote's items do.
    // biome-ignore lint/a11y/useKeyWithClickEvents: the editor's keys pick it (aria-activedescendant)
    <div
      ref={ref}
      id={`bn-suggestion-menu-item-${index}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected || undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPick}
      className="flex min-h-9 cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden hover:bg-accent aria-selected:bg-accent pointer-coarse:min-h-11"
    >
      {item.kind === 'agent' ? (
        <AgentAvatar agent={item} className="size-5 [&_svg]:size-3" />
      ) : (
        <span
          aria-hidden
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-muted-foreground [&_svg]:size-3"
        >
          <UserRound />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">
        {item.name}
        {item.subtitle && (
          <span className="text-muted-foreground">
            {' — '}
            {item.subtitle}
          </span>
        )}
      </span>
      <span className="shrink-0 text-muted-foreground text-xs">
        {item.kind === 'agent' ? 'Agent' : 'Member'}
      </span>
    </div>
  );
}
