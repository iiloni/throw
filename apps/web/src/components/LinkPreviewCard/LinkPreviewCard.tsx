import { type LinkPreview, linkDomain } from '@throw/shared';
import { Copy, Globe, MoreVertical, RefreshCw, Share2 } from 'lucide-react';
import type { CSSProperties } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useLinkPreviewsSupport } from '@/lib/compatibility';
import {
  assetUrl,
  canShare,
  copyLink,
  linkTitle,
  type ResolvedLink,
  refreshLinkPreview,
  shareLink,
} from '@/lib/linkPreviews';
import { cn } from '@/lib/utils';

/** Tints an element with a link's site color (see `[data-link-tint]` in styles.css). */
export function linkTint(preview: LinkPreview | undefined) {
  const hue = preview?.hue ?? null;
  return {
    'data-link-tint': '',
    'data-link-hue': hue ?? undefined,
    style: (hue === null ? {} : { '--link-hue': hue }) as CSSProperties,
  };
}

/** A site's icon, or a globe for sites without one (and before the preview arrives). */
export function SiteIcon({ link, className }: { link: ResolvedLink; className?: string }) {
  const hash = link.preview?.iconHash;
  if (!hash) {
    return <Globe aria-hidden className={cn('size-4 shrink-0 text-link-accent', className)} />;
  }
  return (
    <img
      src={assetUrl(hash)}
      alt=""
      loading="lazy"
      draggable={false}
      // Many icons are dark marks on nothing, which vanish on a dark card without a backing.
      className={cn(
        'size-4 shrink-0 rounded-[4px] bg-[light-dark(transparent,oklch(0.97_0_0))] object-contain',
        className,
      )}
    />
  );
}

function Thumbnail({ link }: { link: ResolvedLink }) {
  const imageHash = link.preview?.imageHash;
  return (
    <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-link-accent/12">
      {imageHash ? (
        <img
          src={assetUrl(imageHash)}
          alt=""
          loading="lazy"
          draggable={false}
          className="size-full object-cover"
        />
      ) : (
        <SiteIcon link={link} className="size-7 rounded-md" />
      )}
    </div>
  );
}

/**
 * A web link from the task's text as Catch's link card: thumbnail, title and site, tinted with
 * the site's color (ADR 0020). Tapping opens the link; the menu copies, shares or refreshes it.
 * Before the server has a preview (offline, or while it fetches) the card shows the address.
 */
export function LinkPreviewCard({
  link,
  workspaceId,
  className,
}: {
  link: ResolvedLink;
  workspaceId: string;
  className?: string;
}) {
  const { preview } = link;
  const pending = !preview || preview.status === 'pending';
  const site = preview?.siteName ?? linkDomain(link.url);

  return (
    <article
      data-link-card={link.url}
      data-link-status={preview?.status ?? 'none'}
      aria-label={linkTitle(link)}
      {...linkTint(preview)}
      className={cn(
        'relative flex min-w-0 rounded-2xl bg-link text-card-foreground shadow-[0_1px_2px_oklch(0_0_0/0.06)] ring-1 ring-foreground/[0.06] ring-inset',
        className,
      )}
    >
      <a
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        draggable={false}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-2 pr-11 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <Thumbnail link={link} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p
            className={cn(
              'line-clamp-2 break-words font-medium text-sm leading-snug',
              !preview?.title && 'text-muted-foreground',
            )}
          >
            {linkTitle(link)}
          </p>
          {pending && preview?.title === undefined ? (
            <span
              aria-hidden
              className="h-3 w-2/3 animate-pulse rounded-full bg-foreground/10 motion-reduce:animate-none"
            />
          ) : null}
          <p className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <SiteIcon link={link} className="size-3.5" />
            <span className="truncate">{site}</span>
          </p>
        </div>
      </a>
      <LinkMenu link={link} workspaceId={workspaceId} />
    </article>
  );
}

function LinkMenu({ link, workspaceId }: { link: ResolvedLink; workspaceId: string }) {
  // Rows kept on the device outlive a server downgraded since; it could not refresh them.
  const canRefresh = useLinkPreviewsSupport();
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Link options"
          className="absolute top-1/2 right-1 size-9 -translate-y-1/2 rounded-full text-muted-foreground"
          // Keeps focus (and the keyboard) in the description when the card sits under it.
          onPointerDown={(event) => event.stopPropagation()}
        >
          <MoreVertical className="size-5" />
        </Button>
      </DropdownMenuTrigger>
      {/* Above the task pane and the phone's drawer. */}
      <DropdownMenuContent align="end" className="z-[80]">
        <DropdownMenuItem onSelect={() => void copyLink(link.href)}>
          <Copy /> Copy link
        </DropdownMenuItem>
        {canShare() && (
          <DropdownMenuItem onSelect={() => shareLink(link)}>
            <Share2 /> Share
          </DropdownMenuItem>
        )}
        {canRefresh && (
          <DropdownMenuItem
            disabled={!link.preview || link.preview.status === 'pending'}
            onSelect={() => void refreshLinkPreview(workspaceId, link.url)}
          >
            <RefreshCw /> Refresh preview
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The web links in a task's description and comments, as preview cards. The links stay in the
 * text; these only show where they go. GitHub pull requests and issues the task has as links
 * are listed there instead.
 */
export function TaskLinkPreviews({
  links,
  workspaceId,
  className,
}: {
  links: readonly ResolvedLink[];
  workspaceId: string;
  className?: string;
}) {
  if (links.length === 0) return null;
  return (
    <section aria-label="Web links" className={cn('flex flex-col gap-2', className)}>
      <h2 className="px-1 font-medium text-muted-foreground text-xs">Web links</h2>
      <ul className="flex flex-col gap-2">
        {links.map((link) => (
          <li key={link.url}>
            <LinkPreviewCard link={link} workspaceId={workspaceId} />
          </li>
        ))}
      </ul>
    </section>
  );
}
