import type { Comment, CommentBody, Description } from '@throw/shared';
import { PanelRightClose, PanelRightOpen, SendHorizontal } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { LazyDescriptionEditor } from '@/components/DescriptionEditor/LazyDescriptionEditor';
import { IconButton } from '@/components/IconButton/IconButton';
import { Button } from '@/components/ui/button';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { readCommentDraft, storeCommentDraft } from '@/lib/commentDrafts';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { cn } from '@/lib/utils';
import { ReplyBanner } from './CommentReply';
import { hasCommentText } from './history';
import { commentSurface } from './timelineParts';

const same = (a: Description, b: Description) => JSON.stringify(a) === JSON.stringify(b);
const apple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/**
 * Writes a new comment for `draftFor`'s task, or edits `initialContent`. A new comment's
 * text is kept on this device until it is posted or cancelled; an edit lives in the editor.
 * `bare` leaves out its own surface, for an edit on the comment's card.
 */
export function CommentComposer({
  initialContent = null,
  draftFor,
  onSave,
  onCancel,
  bare = false,
  taskId = draftFor,
  mentionsIn,
  replyTo = null,
  onClearReply,
  onShowReply,
  beside,
  fill = false,
  className,
}: {
  className?: string;
  /** Goes to the comment replied to in the thread beside, from the reply banner. */
  onShowReply?: () => void;
  /**
   * In a workspace, whether the comment is written beside the comments or below them (THR-254),
   * and the toggle between the two; absent where there is no room for it.
   */
  beside?: { on: boolean; toggle: () => void };
  /** Fills its pane: the text scrolls between the reply banner and the footer. */
  fill?: boolean;
  /** The workspace whose members and agents `@` offers. */
  mentionsIn?: string;
  /** The comment a new comment replies to, shown above the text until it is let go. */
  replyTo?: Comment | null;
  onClearReply?: () => void;
  initialContent?: Description;
  draftFor?: string;
  onSave: (body: CommentBody) => void;
  onCancel: () => void;
  bare?: boolean;
  /** The task commented on, where `draftFor` does not name it: for its task references. */
  taskId?: string;
}) {
  const [start] = useState(() => (draftFor ? readCommentDraft(draftFor) : null) ?? initialContent);
  const [body, setBody] = useState(start);
  const [error, setError] = useState<string | null>(null);
  const writing = hasCommentText(body);
  // Text that exists nowhere else holds an update's reload: an edit only once it differs.
  const unsaved = initialContent === null ? writing : !same(body, initialContent);
  useEffect(() => (unsaved ? holdUpdateReload() : undefined), [unsaved]);
  function save() {
    if (!body?.length || !hasCommentText(body)) return;
    try {
      onSave(body);
      if (draftFor) storeCommentDraft(draftFor, null);
    } catch {
      setError('Could not save this comment. Your text is kept here.');
    }
  }
  function cancel() {
    if (draftFor) storeCommentDraft(draftFor, null);
    onCancel();
  }
  const verb = initialContent ? 'save' : 'send';
  const editor = (
    <LazyDescriptionEditor
      initialContent={start}
      referencesFor={taskId}
      mentionsIn={mentionsIn}
      editable
      sideMenu={false}
      // The footer under the caret: Cancel and Send stay in view as lines are added.
      scrollClearance={fill ? 0 : 40}
      autoFocus
      placeholder="Write a comment…"
      onChange={(document) => {
        setBody(document);
        if (draftFor) storeCommentDraft(draftFor, hasCommentText(document) ? document : null);
      }}
    />
  );
  const banner = onClearReply && (
    <ReplyBanner target={replyTo} onClear={onClearReply} onShow={onShowReply} />
  );
  const fillText = (children: ReactNode) => (
    <ScrollArea edges className="min-h-0 flex-1 [--scrollbar-inset:0.75rem]">
      <ScrollAreaViewport>
        {/* The whole pane below the text is the editor's, so a click there writes. */}
        <div className="flex min-h-full flex-col px-4 pt-4 pb-6 [&_.bn-container]:flex-1">
          {children}
        </div>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollArea>
  );
  return (
    <section
      aria-label="Comment editor"
      data-comment-composer={fill ? 'beside' : undefined}
      className={cn(
        'comment-composer',
        fill && 'flex min-h-0 flex-1 flex-col',
        !bare &&
          cn(
            commentSurface,
            'px-3.5 pt-3 pb-2 transition-shadow duration-200 focus-within:ring-ring/45 sm:px-4',
          ),
        className,
      )}
      // Before the editor, which would otherwise take Mod-Enter for itself.
      onKeyDownCapture={(event) => {
        if (
          event.key !== 'Enter' ||
          !(event.metaKey || event.ctrlKey) ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        save();
      }}
    >
      {fill ? (
        <>
          {banner && (
            <div className="shrink-0 px-4 pt-4 [&_[data-reply-banner]]:mb-0">{banner}</div>
          )}
          {fillText(editor)}
        </>
      ) : (
        <>
          {banner}
          {editor}
        </>
      )}
      {error && (
        <p role="alert" className={cn('mt-2 text-destructive text-sm', fill && 'px-4')}>
          {error}
        </p>
      )}
      <div
        className={cn(
          'flex items-center gap-1',
          fill ? 'shrink-0 border-foreground/[0.08] border-t px-3 py-2.5' : 'mt-2',
        )}
      >
        {/* A keyboard's shortcut, where there is a keyboard to press it on. */}
        <span
          aria-hidden
          className={cn(
            'mr-auto hidden items-center gap-1 text-muted-foreground text-xs transition-opacity duration-150 pointer-fine:inline-flex',
            !writing && 'opacity-0',
          )}
        >
          <kbd className="rounded-md bg-foreground/[0.07] px-1.5 py-px font-sans text-[0.6875rem]">
            {apple ? '⌘' : 'Ctrl'} ↵
          </kbd>
          to {verb}
        </span>
        {beside && (
          <IconButton
            label={beside.on ? 'Write below the comments' : 'Write beside the comments'}
            shortcut="commentBeside"
            data-comment-beside-toggle=""
            // Keeps the caret where it was until the comment's other place takes it.
            onPointerDown={(event) => event.preventDefault()}
            onClick={beside.toggle}
            className="ml-auto text-muted-foreground hover:text-foreground [&_svg]:size-4"
          >
            {beside.on ? <PanelRightClose /> : <PanelRightOpen />}
          </IconButton>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(!beside && 'ml-auto')}
          onClick={cancel}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!writing}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          className="rounded-full transition-[opacity,background-color]"
          onClick={save}
        >
          <SendHorizontal aria-hidden />
          {initialContent ? 'Save' : 'Send'}
        </Button>
      </div>
    </section>
  );
}
