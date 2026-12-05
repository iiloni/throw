import { findMentions, type Mentionable } from '@throw/shared';
import type { Node } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { isSelf } from '@/lib/mentionSuggestions';

const key = new PluginKey<DecorationSet>('mentions');

// Stands in for text a mention may not run through: code, a link, a hard break.
const BARRIER = '￼';

/** The attributes a mention is drawn with, here and in the preview. */
export function mentionAttributes(mentionable: Mentionable) {
  return {
    class: 'mention',
    'data-mention': mentionable.kind,
    ...(isSelf(mentionable) ? { 'data-self': '' } : {}),
  };
}

function decorate(doc: Node, index: readonly Mentionable[] | null) {
  if (!index?.length) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.spec.code) return false;
    if (!node.isTextblock) return true;
    let text = '';
    const positions: number[] = [];
    node.forEach((child, offset) => {
      const usable =
        child.isText &&
        !child.marks.some((mark) => mark.type.spec.code || mark.type.name === 'link');
      if (!usable || !child.text) {
        text += BARRIER;
        positions.push(-1);
        return;
      }
      text += child.text;
      for (let i = 0; i < child.text.length; i++) positions.push(pos + 1 + offset + i);
    });
    for (const match of findMentions(text, index)) {
      const from = positions[match.start]!;
      const to = positions[match.end - 1]! + 1;
      decorations.push(
        Decoration.inline(from, to, {
          ...mentionAttributes(match.mentionable),
          spellcheck: 'false',
        }),
      );
    }
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * Draws each `@Name` of a known participant as a mention, leaving the text untouched, so the
 * stored document and its Markdown hold only `@Name` (see `@throw/shared`'s `mentions.ts`).
 * `read` is asked on every change; `refreshMentions` asks it again after the list changed.
 */
export function mentionPlugin(read: () => readonly Mentionable[] | null) {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_config, state) => decorate(state.doc, read()),
      apply: (tr, set, _old, state) =>
        tr.docChanged || tr.getMeta(key) ? decorate(state.doc, read()) : set,
    },
    props: { decorations: (state) => key.getState(state) },
  });
}

export function refreshMentions(view: EditorView) {
  view.dispatch(view.state.tr.setMeta(key, true).setMeta('addToHistory', false));
}
