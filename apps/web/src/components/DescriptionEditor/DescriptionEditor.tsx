import '@blocknote/shadcn/style.css';
import {
  type BlockNoteEditor,
  BlockNoteSchema,
  createExtension,
  defaultBlockSpecs,
} from '@blocknote/core';
import { HistoryExtension, SuggestionMenu } from '@blocknote/core/extensions';
import { en } from '@blocknote/core/locales';
import {
  LinkToolbar,
  LinkToolbarController,
  type LinkToolbarProps,
  useCreateBlockNote,
} from '@blocknote/react';
import { BlockNoteView } from '@blocknote/shadcn';
import { type Description, parseMentionHref } from '@throw/shared';
import { type MouseEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useMentions } from '@/components/Mentions/Mentions';
import { TaskReferenceLayer } from '@/components/TaskReferences/TaskReferenceCard';
import { useTaskReferences } from '@/components/TaskReferences/TaskReferences';
import { useResolvedTheme } from '@/lib/theme';
import { CodeLanguagePicker } from './CodeLanguagePicker';
import { keepClickedCaret } from './clickFocus';
import { codeBlock, syntaxHighlighting } from './codeBlock';
import { pasteCode } from './codePaste';
import { DescriptionMentionMenu } from './DescriptionMentionMenu';
import { DESCRIPTION_PLACEHOLDER } from './DescriptionPreview';
import { DescriptionSideMenuController } from './DescriptionSideMenu';
import { DescriptionSlashMenu } from './DescriptionSlashMenu';
import { DescriptionTaskMenu } from './DescriptionTaskMenu';
import {
  type EditorControls,
  type FormattingState,
  type TextStyle,
  touchEditor,
} from './editorControls';
import { isValidLink, mentionPlugin, openLink } from './mentionPlugin';
import {
  type ReferenceResolver,
  referenceAtCaret,
  refreshTaskReferences,
  taskReferencePlugin,
} from './taskReferencePlugin';

// Catch's editor, narrowed to text blocks. No file nodes, upload handlers or embeds.
export const descriptionEditorSchema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: defaultBlockSpecs.paragraph,
    heading: defaultBlockSpecs.heading,
    bulletListItem: defaultBlockSpecs.bulletListItem,
    numberedListItem: defaultBlockSpecs.numberedListItem,
    checkListItem: defaultBlockSpecs.checkListItem,
    quote: defaultBlockSpecs.quote,
    codeBlock,
    divider: defaultBlockSpecs.divider,
    table: defaultBlockSpecs.table,
  },
});

type Editor = BlockNoteEditor<
  typeof descriptionEditorSchema.blockSchema,
  typeof descriptionEditorSchema.inlineContentSchema,
  typeof descriptionEditorSchema.styleSchema
>;

// A finger formats from the dock's formatting bar, as in Catch; BlockNote's floating toolbar
// and its drag handle, which moves blocks by HTML drag and drop, suit a mouse.
const coarsePointer =
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

// The pane scrolls inside a clipped viewport no wider than its card, which cut off the
// formatting toolbar and the block handle's menu. BlockNote themes the root it portals into.
const portalElements = typeof document === 'undefined' ? undefined : { default: document.body };

/** Content is read on mount; the owner changes the key to accept a remote revision. */
export function DescriptionEditor({
  initialContent,
  editable = false,
  onChange,
  placeholder = DESCRIPTION_PLACEHOLDER,
  autoFocus = false,
  scrollClearance = 0,
  sideMenu = true,
  onControls,
}: {
  initialContent: Description;
  editable?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Keep actions beneath an editor clear of the dock while typing. */
  scrollClearance?: number;
  /** The block handle beside each block, which a comment's card has no room for. */
  sideMenu?: boolean;
  onChange?: (document: Description) => void;
  /** Hands the owner this editor's controls while it is mounted, for its undo and redo. */
  onControls?: (controls: EditorControls | null) => void;
}) {
  const theme = useResolvedTheme();
  // `#KEY-N` resolves against the synced tasks as they are now; the plugin reads this on
  // every change, and is asked to read it again when the tasks change (below).
  const references = useTaskReferences();
  const resolver = useRef<ReferenceResolver | null>(null);
  resolver.current = references && {
    editable,
    resolve(identifier) {
      const found = references.index.resolve(references.workspaceId, identifier);
      return (
        found && {
          taskId: found.task.id,
          category: found.status?.category ?? 'backlog',
          label: found.task.title || 'Untitled task',
        }
      );
    },
  };
  // Who a comment can @mention, under a `MentionScope`; other text offers no one.
  const mentions = useMentions();
  const editor = useCreateBlockNote({
    schema: descriptionEditorSchema,
    extensions: [
      syntaxHighlighting,
      keepClickedCaret(),
      createExtension({
        key: 'taskReferences',
        prosemirrorPlugins: [taskReferencePlugin(() => resolver.current), mentionPlugin()],
      }),
    ],
    // Mentions are links to `throw-mention:`, which BlockNote would draw without an address
    // and open on a click.
    links: { isValidLink, onClick: openLink },
    pasteHandler: pasteCode,
    initialContent: initialContent?.length
      ? (initialContent as (typeof descriptionEditorSchema.PartialBlock)[])
      : [{ type: 'paragraph' }],
    trailingBlock: true,
    dictionary: {
      ...en,
      placeholders: { ...en.placeholders, default: placeholder },
    },
  });
  useEffect(() => {
    if (autoFocus && editable) editor.focus();
  }, [autoFocus, editable, editor]);
  const [languageBlock, setLanguageBlock] = useState<{ id: string; anchor: Element } | null>(null);
  function openCodeLanguage(event: MouseEvent<HTMLDivElement>) {
    if (!editable || !(event.target instanceof Element)) return;
    // A code block draws its language button itself, outside React (see codeBlock.ts).
    const language = event.target.closest('.description-code-language > button');
    if (language && editor.domElement?.contains(language)) {
      const id = language.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
      if (id) setLanguageBlock((open) => (open?.id === id ? null : { id, anchor: language }));
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: redraw when the tasks change
  useEffect(() => {
    const view = editor.prosemirrorView;
    if (view) refreshTaskReferences(view);
  }, [editor, references]);
  // On a desktop, the caret resting inside a reference shows its card, as hovering does.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [caretReference, setCaretReference] = useState<Element | null>(null);
  useEffect(() => {
    if (!editable || coarsePointer) return;
    const read = () =>
      setCaretReference(
        editor.isFocused() && editor.prosemirrorView
          ? referenceAtCaret(editor.prosemirrorView)
          : null,
      );
    const offSelection = editor.onSelectionChange(read);
    const dom = editor.prosemirrorView?.dom;
    dom?.addEventListener('blur', read);
    return () => {
      offSelection();
      dom?.removeEventListener('blur', read);
    };
  }, [editor, editable]);
  const controls = useMemo(() => createControls(editor), [editor]);
  useEffect(() => {
    if (!editable || !onControls) return;
    onControls(controls);
    return () => onControls(null);
  }, [editable, onControls, controls]);
  // While it has focus on a touch screen, this editor is the one the dock formats.
  useEffect(() => {
    if (!editable || !coarsePointer) return;
    const dom = editor.prosemirrorView?.dom;
    if (!dom) return;
    const claim = () => touchEditor.set(controls);
    const release = () => {
      if (touchEditor.get() === controls) touchEditor.set(null);
    };
    if (dom.contains(document.activeElement)) claim();
    dom.addEventListener('focus', claim);
    dom.addEventListener('blur', release);
    return () => {
      dom.removeEventListener('focus', claim);
      dom.removeEventListener('blur', release);
      release();
    };
  }, [editor, editable, controls]);
  // Catch keeps the caret above its native keyboard and dock. Throw owns the same inset
  // as a CSS token, so observe it rather than installing a second keyboard tracker. A dock
  // resting over the scroll area declares itself as the area's bottom scroll padding, and
  // toolbars floating over its top as its top scroll padding.
  useEffect(() => {
    if (!editable) return;
    let frame = 0;
    const inset = () =>
      Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--keyboard'),
      ) || 0;
    /** `risen`: how far the keyboard has just come up, shortening the area under the caret. */
    function keepCaret(keyboard: number, risen = 0) {
      if (!editor.isFocused()) return;
      const view = editor.prosemirrorView;
      const area = view.dom.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      // Something on the page is already scrolling itself into view around the editor.
      if (!area || area.dataset.revealing !== undefined) return;
      const style = getComputedStyle(area);
      const covered = Number.parseFloat(style.scrollPaddingBottom) || 0;
      const coveredTop = Number.parseFloat(style.scrollPaddingTop) || 0;
      if (keyboard <= 0 && covered <= 0 && coveredTop <= 0) return;
      const caret = view.coordsAtPos(view.state.selection.head);
      const rect = area.getBoundingClientRect();
      const top = rect.top + coveredTop;
      const bottom = rect.bottom - covered - 16 - scrollClearance;
      if (risen > 0) {
        const left = area.scrollHeight - area.clientHeight - area.scrollTop;
        // An area resting at its end stays there, riding the keyboard from its first step;
        // another only makes room for the caret. Neither takes the caret above the top.
        const by = left <= risen + 1 ? left : caret.bottom - bottom + 12;
        area.scrollTop += Math.max(Math.min(by, caret.top - top), 0);
        return;
      }
      // Only a caret hidden under the toolbars: one scrolled further up was scrolled away.
      if (caret.top < top && caret.bottom > rect.top) area.scrollTop -= top - caret.top + 12;
      else if (caret.bottom > bottom) area.scrollTop += caret.bottom - bottom + 12;
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => keepCaret(inset()));
    }
    let keyboard = inset();
    const observer = new MutationObserver(() => {
      const risen = inset() - keyboard;
      keyboard += risen;
      // Moved in the keyboard's own frame. The scheduled look is put off by each of its steps, so
      // on its own it would leave the caret covered until the keyboard had stopped, then jump.
      if (risen > 0) keepCaret(keyboard, risen);
      schedule();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    const offSelection = editor.onSelectionChange(schedule);
    const offChange = editor.onChange(schedule);
    return () => {
      observer.disconnect();
      offSelection();
      offChange();
      cancelAnimationFrame(frame);
    };
  }, [editor, editable, scrollClearance]);

  return (
    <div ref={setRoot} className="description-editor">
      <BlockNoteView
        editor={editor}
        editable={editable}
        theme={theme}
        filePanel={false}
        formattingToolbar={!coarsePointer}
        sideMenu={false}
        slashMenu={false}
        linkToolbar={false}
        portalElements={portalElements}
        onChange={() => onChange?.(editor.document as Description)}
        onClick={openCodeLanguage}
        className="task-editor"
      >
        <LinkToolbarController linkToolbar={TextLinkToolbar} />
        <DescriptionSlashMenu />
        {references && <DescriptionTaskMenu references={references} />}
        {editable && mentions && <DescriptionMentionMenu mentionables={mentions} />}
        {sideMenu && !coarsePointer && <DescriptionSideMenuController />}
      </BlockNoteView>
      {references && (
        <TaskReferenceLayer
          root={root}
          references={references}
          editable={editable}
          caret={caretReference}
        />
      )}
      {editable && languageBlock && (
        <CodeLanguagePicker
          key={languageBlock.id}
          editor={editor}
          blockId={languageBlock.id}
          anchor={languageBlock.anchor}
          onClose={() => setLanguageBlock(null)}
        />
      )}
    </div>
  );
}

function createControls(editor: Editor): EditorControls {
  const listeners = new Set<() => void>();
  let state = readState(editor);

  function refresh() {
    const next = readState(editor);
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const listener of listeners) listener();
  }

  function selectedBlocks() {
    return editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
  }

  return {
    getState: () => state,
    subscribe(listener) {
      if (listeners.size === 0) refresh();
      listeners.add(listener);
      const offChange = editor.onChange(refresh);
      const offSelection = editor.onSelectionChange(refresh);
      return () => {
        listeners.delete(listener);
        offChange?.();
        offSelection?.();
      };
    },
    toggleStyle(style) {
      editor.toggleStyles({ [style]: true });
      // Toggling with an empty selection only changes the stored marks, which fires no event.
      refresh();
    },
    toggleBlock(kind) {
      const blocks = selectedBlocks();
      const off = blocks.every((block) => block.type === kind);
      editor.transact(() => {
        for (const block of blocks) {
          editor.updateBlock(
            block,
            off
              ? { type: 'paragraph' }
              : kind === 'heading'
                ? { type: 'heading', props: { level: 3 } }
                : { type: kind },
          );
        }
      });
      refresh();
    },
    insertSlash() {
      editor
        .getExtension(SuggestionMenu)
        ?.openSuggestionMenu('/', { deleteTriggerCharacter: true });
    },
    indent() {
      if (editor.canNestBlock()) editor.nestBlock();
      refresh();
    },
    outdent() {
      if (editor.canUnnestBlock()) editor.unnestBlock();
      refresh();
    },
    undo() {
      // Only hold on to focus: taking it would raise a keyboard the user had put away.
      const focused = editor.isFocused();
      editor.undo();
      if (focused) editor.focus();
      refresh();
    },
    redo() {
      const focused = editor.isFocused();
      editor.redo();
      if (focused) editor.focus();
      refresh();
    },
  };
}

function readState(editor: Editor): FormattingState {
  const active: Partial<Record<TextStyle, unknown>> = editor.getActiveStyles();
  const history = editor.getExtension(HistoryExtension);
  return {
    styles: {
      bold: Boolean(active.bold),
      italic: Boolean(active.italic),
      underline: Boolean(active.underline),
      strike: Boolean(active.strike),
    },
    block: editor.getTextCursorPosition().block.type,
    canIndent: editor.canNestBlock(),
    canOutdent: editor.canUnnestBlock(),
    canUndo: history ? editor.canExec(history.undoCommand) : false,
    canRedo: history ? editor.canExec(history.redoCommand) : false,
  };
}

/** BlockNote's toolbar for a link, which a mention, written as one, goes without. */
function TextLinkToolbar(props: LinkToolbarProps) {
  return parseMentionHref(props.url) ? null : <LinkToolbar {...props} />;
}
