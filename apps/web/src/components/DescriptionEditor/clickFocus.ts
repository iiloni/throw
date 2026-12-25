import { createExtension } from '@blocknote/core';
import { Plugin } from 'prosemirror-state';

/** How long after gaining focus ProseMirror compares the page's caret with its own. */
const PROSEMIRROR_FOCUS_DELAY = 20;

/**
 * Keeps the caret where a click or tap put it when that press also focuses the editor.
 *
 * ProseMirror learns of a caret the browser moved from `selectionchange`. Shortly after it
 * gains focus, it puts back its own caret if the page shows another. A busy browser can send
 * `selectionchange` later than that, so the caret jumped from the pressed text to where it was
 * before. Announcing the change just ahead of that check has ProseMirror read the pressed
 * position first.
 *
 * Only a press counts: focus by keyboard can reset the browser's caret to the start of the
 * text, and ProseMirror is then right to restore its own.
 */
export const keepClickedCaret = createExtension(() => {
  let pressing = false;
  return {
    key: 'keepClickedCaret',
    prosemirrorPlugins: [
      new Plugin({
        props: {
          handleDOMEvents: {
            mousedown() {
              pressing = true;
              // The browser moves focus while it handles the press, before any timer runs.
              setTimeout(() => {
                pressing = false;
              });
              return false;
            },
            focus(view) {
              if (!pressing) return false;
              // This handler runs before ProseMirror's own, so its equal timer fires first.
              setTimeout(() => {
                if (!view.isDestroyed && view.hasFocus()) {
                  view.dom.ownerDocument.dispatchEvent(new Event('selectionchange'));
                }
              }, PROSEMIRROR_FOCUS_DELAY);
              return false;
            },
          },
        },
      }),
    ],
  };
});
