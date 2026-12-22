import type { Mentionable, MentionTarget } from '@throw/shared';
import { signedInUserId } from './collections';

/** Whether a mention is of the person signed in on this device. */
export const isSelf = (target: MentionTarget) =>
  target.kind === 'person' && target.id === signedInUserId;

const fold = (text: string) => text.toLocaleLowerCase('en');

/**
 * The participants `query` (what follows the `@`) could be naming: names that start with it
 * first, then names with a word that does, then any that hold it; people before agents, then
 * by name. Never the person writing, nor an agent that is paused or has no connected token. A query
 * no name holds, such as a picked name and the
 * sentence going on, offers nothing, so the menu closes and Enter stays a new line.
 */
export function mentionSuggestions(mentionables: readonly Mentionable[], query: string) {
  if (/^\s/.test(query)) return [];
  const wanted = fold(query);
  const rank = (mentionable: Mentionable) => {
    const name = fold(mentionable.name);
    if (name.startsWith(wanted)) return 0;
    if (name.split(/\s+/).some((word) => word.startsWith(wanted))) return 1;
    return name.includes(wanted) ? 2 : -1;
  };
  const kind = (mentionable: Mentionable) => (mentionable.kind === 'person' ? 0 : 1);
  return mentionables
    .filter((mentionable) => mentionable.connected && !mentionable.paused && !isSelf(mentionable))
    .map((mentionable) => ({ mentionable, rank: rank(mentionable) }))
    .filter(({ rank }) => rank >= 0)
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        kind(a.mentionable) - kind(b.mentionable) ||
        a.mentionable.name.localeCompare(b.mentionable.name),
    )
    .slice(0, 8)
    .map(({ mentionable }) => mentionable);
}
