import { type MentionTarget, parseMentionHref } from '@throw/shared';
import type { Node } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { isSelf } from '@/lib/mentionSuggestions';

const key = new PluginKey<DecorationSet>('mentions');

/** The attributes a mention is drawn with, here and in the preview. */
export function mentionAttributes(target: MentionTarget) {
  return {
    class: 'mention',
    'data-mention': target.kind,
    ...(isSelf(target) ? { 'data-self': '' } : {}),
  };
}

// BlockNote's own test of a link address (not exported), which a mention's fails.
const ALLOWED =
  /^(?:(?:http|https|ftp|ftps|mailto|tel|callto|sms|cid|xmpp):|[^a-z]|[a-z0-9+.-]+(?:[^a-z+.\-:]|$))/i;
const WHITESPACE = /[\0-\x20\s]/g;

/**
 * Which link addresses the editor keeps: BlockNote's, and mentions, which it would otherwise
 * draw without their address.
 */
export const isValidLink = (href: string) =>
  !href || ALLOWED.test(href.replace(WHITESPACE, '')) || parseMentionHref(href) !== null;

const mentionAnchor = (target: EventTarget | null) =>
  target instanceof Element ? target.closest('a[href^="throw-mention:"]') : null;

/**
 * A click on a link in an editable editor: a mention goes nowhere, any other link opens in a
 * new window, as BlockNote's own handler does.
 */
export function openLink(event: MouseEvent) {
  if (mentionAnchor(event.target)) return true;
  const anchor =
    event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('a[data-inline-content-type="link"]')
      : null;
  if (!anchor?.href) return false;
  window.open(anchor.href, anchor.target || '_blank');
  return true;
}

function decorate(doc: Node) {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const link = node.marks.find((mark) => mark.type.name === 'link');
    const target = link && parseMentionHref(link.attrs.href);
    if (target)
      decorations.push(
        Decoration.inline(pos, pos + node.nodeSize, {
          ...mentionAttributes(target),
          spellcheck: 'false',
        }),
      );
    return false;
  });
  return decorations.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty;
}

/**
 * Draws each mention, a link to `throw-mention:` (see `@throw/shared`'s `mentions.ts`), as a
 * pill, and keeps a click on one from following it.
 */
export function mentionPlugin() {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_config, state) => decorate(state.doc),
      apply: (tr, set, _old, state) => (tr.docChanged ? decorate(state.doc) : set),
    },
    props: {
      decorations: (state) => key.getState(state),
      handleDOMEvents: {
        // A read-only editor leaves links to the browser, which would try the address.
        click(_view, event) {
          if (!mentionAnchor(event.target)) return false;
          event.preventDefault();
          return true;
        },
      },
    },
  });
}
