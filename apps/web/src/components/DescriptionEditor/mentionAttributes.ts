import type { MentionTarget } from '@throw/shared';
import { isSelf } from '@/lib/mentionSuggestions';

/**
 * The attributes a mention is drawn with, by the editor (mentionPlugin) and by its preview,
 * which loads before ProseMirror and so cannot import the plugin.
 */
export function mentionAttributes(target: MentionTarget) {
  return {
    class: 'mention',
    'data-mention': target.kind,
    ...(isSelf(target) ? { 'data-self': '' } : {}),
  };
}
