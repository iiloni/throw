import { type LinkPreview, linkDomain } from '@throw/shared';
import { Globe, RefreshCw } from 'lucide-react';
import type { CSSProperties } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { haptics } from '@/lib/haptics';
import { assetUrl, linkTitle, type ResolvedLink, refreshLinkPreview } from '@/lib/linkPreviews';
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
    <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-link-accent/12">
      {imageHash ? (
        <img
          src={assetUrl(imageHash)}
          alt=""
          loading="lazy"
          draggable={false}
          className="size-full object-cover"
        />
      ) : (
        <SiteIcon link={link} className="size-6 rounded-md" />
      )}
    </div>
  );
}

/**
 * A web link from the task's text as a quiet card: its page's image, title, description and
 * site, on the site's hue (ADR 0020). Tapping opens the link. Refresh fetches it again once the
 * server has a preview to refresh; before that (offline, or while it fetches) the card shows
 * the address.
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
  const pending = preview?.status === 'pending';
  const site = preview?.siteName ?? linkDomain(link.url);
  const title = linkTitle(link);
  return (
    <article
      data-link-card={link.url}
      data-link-status={preview?.status ?? 'none'}
      aria-label={title}
      {...linkTint(preview)}
      className={cn(
        'relative rounded-xl bg-link transition-colors hover:bg-[color-mix(in_oklch,var(--link-bg),var(--foreground)_4%)]',
        className,
      )}
    >
      <a
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        draggable={false}
        aria-label={`${title}. ${site}. Open link`}
        className="flex min-h-11 min-w-0 items-start gap-3 rounded-xl p-2 pr-11 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60"
      >
        <Thumbnail link={link} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
          <span
            className={cn(
              'line-clamp-2 font-medium text-sm leading-snug [overflow-wrap:anywhere]',
              !preview?.title && 'text-foreground/75',
            )}
          >
            {title}
          </span>
          {preview?.description ? (
            <span className="line-clamp-2 text-muted-foreground text-xs leading-snug">
              {preview.description}
            </span>
          ) : pending && !preview?.title ? (
            <span
              aria-hidden
              className="my-1 h-2.5 w-2/3 animate-pulse rounded-full bg-foreground/10 motion-reduce:animate-none"
            />
          ) : null}
          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
            <SiteIcon link={link} className="size-3.5" />
            <span className="truncate">{site}</span>
          </span>
        </span>
      </a>
      {preview && (
        <IconButton
          label={pending ? 'Fetching preview' : 'Refresh preview'}
          disabled={pending}
          className="absolute top-1.5 right-1.5 z-10 size-8 rounded-lg text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground after:absolute after:-inset-1.5 disabled:opacity-60 [&_svg]:size-4"
          onClick={() => {
            haptics.selection();
            void refreshLinkPreview(workspaceId, link.url);
          }}
        >
          <RefreshCw className={cn(pending && 'animate-spin motion-reduce:animate-none')} />
        </IconButton>
      )}
    </article>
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
    <section aria-label="Web links" className={cn('flex flex-col gap-1', className)}>
      <h2 className="px-1 font-medium text-muted-foreground text-xs">Web links</h2>
      <ul className="flex flex-col gap-1.5">
        {links.map((link) => (
          <li key={link.url}>
            <LinkPreviewCard link={link} workspaceId={workspaceId} />
          </li>
        ))}
      </ul>
    </section>
  );
}
