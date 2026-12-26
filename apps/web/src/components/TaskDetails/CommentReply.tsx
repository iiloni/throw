import { type Comment, commentExcerpt } from '@throw/shared';
import { Reply, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { IconButton } from '@/components/IconButton/IconButton';
import { useAgent, useMentionNames } from '@/lib/mentionables';
import { curves, springs } from '@/lib/motion';
import { speaker } from './timelineParts';

/**
 * Brings the comment `id` into view in the list `from` sits in (a task may draw its comments
 * twice, in its card and its activity pane), focuses it and lights its card briefly.
 */
export function jumpToComment(from: HTMLElement, id: string, reducedMotion: boolean) {
  const item = from.closest('ol')?.querySelector<HTMLElement>(`[id="history-${id}"]`);
  if (!item) return false;
  item.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'instant' : 'smooth' });
  item.focus({ preventScroll: true });
  lightComment(item);
  return true;
}

/** Lights the card of the comment `item` briefly, so the eye finds it where it landed. */
export function lightComment(item: HTMLElement) {
  const card = item.querySelector<HTMLElement>('article');
  if (card && typeof card.animate === 'function') {
    const rest = getComputedStyle(card).backgroundColor;
    const lit = 'color-mix(in oklab, var(--brand) 14%, transparent)';
    card.animate(
      [
        { backgroundColor: lit, offset: 0 },
        { backgroundColor: lit, offset: 0.35 },
        { backgroundColor: rest, offset: 1 },
      ],
      {
        duration: curves.flash.duration * 1000,
        easing: `cubic-bezier(${curves.flash.ease.join(',')})`,
      },
    );
  }
}

/** What stands for a comment that has files and no text. */
const NO_TEXT = 'Attached files';

/**
 * The quote a reply opens with: who wrote the comment it answers and how that starts, on one
 * line. Pressing it goes to that comment. `target` is null once the comment is gone.
 */
export function ReplyQuote({ target }: { target: Comment | null }) {
  const reducedMotion = useReducedMotion() === true;
  if (!target)
    return (
      <p className="mt-1.5 flex items-center gap-2 rounded-lg border-foreground/15 border-l-2 bg-foreground/[0.03] py-1 pr-2 pl-2.5 text-muted-foreground text-xs italic">
        Original comment deleted
      </p>
    );
  return <Quote target={target} reducedMotion={reducedMotion} />;
}

function Quote({ target, reducedMotion }: { target: Comment; reducedMotion: boolean }) {
  const name = useSpeaker(target);
  const excerpt = commentExcerpt(target.body, 140, useMentionNames(target.workspaceId)) || NO_TEXT;
  return (
    <button
      type="button"
      data-reply-quote=""
      aria-label={`Reply to ${name}: ${excerpt}. Show that comment`}
      onClick={(event) => jumpToComment(event.currentTarget, target.id, reducedMotion)}
      className="mt-1.5 flex w-full min-w-0 items-center gap-2 rounded-lg border-foreground/15 border-l-2 bg-foreground/[0.035] py-1 pr-2 pl-2.5 text-left text-xs outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:min-h-9"
    >
      <Reply aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium text-foreground/80">{name}</span>
      <span className="min-w-0 truncate text-muted-foreground">{excerpt}</span>
    </button>
  );
}

/**
 * Above a new comment, the comment it will reply to, which can be let go. It opens and folds
 * its own room, so setting a reply on an open composer moves nothing abruptly. Written beside
 * the thread, pressing it shows that comment there (`onShow`).
 */
export function ReplyBanner({
  target,
  onClear,
  onShow,
}: {
  target: Comment | null;
  onClear: () => void;
  onShow?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {target && (
        <motion.div
          key={target.id}
          initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={{
            height: 'auto',
            opacity: 1,
            transition: reducedMotion
              ? curves.fade
              : { height: springs.pane, default: curves.enter },
          }}
          exit={
            reducedMotion
              ? { opacity: 0, transition: curves.fade }
              : { height: 0, opacity: 0, transition: { height: curves.fold, default: curves.fade } }
          }
          style={{ overflow: 'clip' }}
        >
          <div
            data-reply-banner=""
            className="mb-2 flex min-w-0 items-center gap-2 rounded-lg border-brand/60 border-l-2 bg-foreground/[0.035] py-0.5 pr-0.5 pl-2.5 text-xs"
          >
            <Reply aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            {onShow ? (
              <button
                type="button"
                data-reply-show=""
                onClick={onShow}
                className="min-w-0 flex-1 truncate rounded-md py-1 text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <BannerText target={target} />
                <span className="sr-only">. Show that comment</span>
              </button>
            ) : (
              <p className="min-w-0 flex-1 truncate">
                <BannerText target={target} />
              </p>
            )}
            <IconButton
              label="Cancel reply"
              className="size-7 text-muted-foreground hover:text-foreground pointer-coarse:size-9 [&_svg]:size-3.5"
              onClick={onClear}
            >
              <X />
            </IconButton>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function BannerText({ target }: { target: Comment }) {
  return (
    <>
      <span className="text-muted-foreground">Replying to </span>
      <span className="font-medium">
        <Speaker target={target} />
      </span>
      <span className="text-muted-foreground"> · {<Excerpt target={target} />}</span>
    </>
  );
}

function Excerpt({ target }: { target: Comment }) {
  return commentExcerpt(target.body, 140, useMentionNames(target.workspaceId)) || NO_TEXT;
}

function useSpeaker(target: Comment) {
  return speaker(target, useAgent(target.workspaceId, target.viaAgentId)?.name);
}

function Speaker({ target }: { target: Comment }) {
  return useSpeaker(target);
}
