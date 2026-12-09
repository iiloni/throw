import type { MentionTarget } from '@throw/shared';
import { agentLook } from '@/lib/mentionables';
import { isSelf } from '@/lib/mentionSuggestions';

/**
 * The attributes a mention is drawn with, by the editor (mentionPlugin) and by its preview,
 * which loads before ProseMirror and so cannot import the plugin.
 */
export function mentionAttributes(target: MentionTarget) {
  // An agent's mention wears its color (THR-201), so who is asked stands out at a glance.
  const color = target.kind === 'agent' ? agentLook(target.id)?.color : null;
  return {
    class: 'mention',
    'data-mention': target.kind,
    ...(isSelf(target) ? { 'data-self': '' } : {}),
    ...(color ? { 'data-color': color } : {}),
  };
}
