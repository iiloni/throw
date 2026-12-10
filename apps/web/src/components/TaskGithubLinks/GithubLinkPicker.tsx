import type { GithubRelease, Task } from '@throw/shared';
import { Check, Rocket, X } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { Highlighted } from '@/components/CommandPalette/SearchContent';
import { IconButton } from '@/components/IconButton/IconButton';
import { PickerField } from '@/components/PickerField/PickerField';
import { focusLinks } from '@/components/TaskDetails/TaskTimeline';
import { ScrollBox } from '@/components/ui/scroll-area';
import {
  useGithubReleases,
  useTaskGithubLinks,
  useTaskGithubLinksOf,
  useTaskGithubReleasesOf,
} from '@/lib/collections';
import {
  followedRepositoriesText,
  GithubLinkError,
  githubKindLabel,
  githubRepositoryName,
  linkGithub,
  listRepositories,
  namesGithubRepository,
  type PastedGithubItem,
  pastedGithubItems,
  useGithubRepositories,
  useShownGithubLinks,
} from '@/lib/githubLinks';
import {
  pickableReleases,
  releaseQualifier,
  releaseRepoNames,
  releaseShipped,
} from '@/lib/githubReleases';
import { haptics } from '@/lib/haptics';
import {
  ReleaseBindingError,
  setReleaseBinding,
  useShownReleaseBindings,
} from '@/lib/releaseBindings';
import { useSyncStatus } from '@/lib/syncStatus';
import { highlight } from '@/lib/taskSearch';
import { cn } from '@/lib/utils';
import { GithubStateIcon } from './TaskGithubLinks';

/**
 * Any GitHub address, `#12`, `repo#12` or `owner/repo#12`, to explain one that cannot be linked
 * rather than search for it.
 */
const githubText = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|(?:[\w.-]+(?:\/[\w.-]+)?)?#\d+$)/i;

/** Repositories named one by one in the picker's hint; past these it speaks of them together. */
const REPOSITORIES_NAMED = 3;

const publishedOn = (date: string) =>
  new Date(date).toLocaleDateString(undefined, { dateStyle: 'medium' });

/**
 * Links the task to GitHub, apart from its relations to other tasks: a pull request or issue
 * of a repository the project follows, pasted or named by its number (offered in each of them
 * when it follows several, so a tap picks the repository), or the project's releases, which
 * a tap binds the task to or takes it out of. Linking an item closes the picker, as it does in
 * the relation picker; releases stay open to show what is chosen. Everything here is online
 * only, since the server makes the rows (ADR 0017).
 */
export function GithubLinkPicker({
  task,
  onPicked,
  onClose,
}: {
  task: Task;
  onPicked(): void;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { offline } = useSyncStatus();
  const repositories = useGithubRepositories(task.projectId);
  const { links: allLinks } = useTaskGithubLinks();
  const { links: ownLinks } = useTaskGithubLinksOf(task.id);
  const shownLinks = useShownGithubLinks(ownLinks);
  const { releases: allReleases } = useGithubReleases();
  const { bindings } = useTaskGithubReleasesOf(task.id);
  const shownBindings = useShownReleaseBindings(task.id, bindings);
  const bound = useMemo(
    () => new Set(shownBindings.map((binding) => binding.releaseId)),
    [shownBindings],
  );
  const known = useMemo(
    () => allLinks.filter((link) => link.projectId === task.projectId),
    [allLinks, task.projectId],
  );
  const projectReleases = useMemo(
    () => allReleases.filter((release) => release.projectId === task.projectId),
    [allReleases, task.projectId],
  );
  const canPaste = (repositories?.length ?? 0) > 0 && !offline;
  const items =
    canPaste && repositories ? pastedGithubItems(query, repositories, shownLinks, known) : [];
  // Items name their repository once there is more than one to tell apart.
  const nameItemRepos = (repositories?.length ?? 0) > 1;
  const searching = query.trim() !== '';
  const releases =
    items.length > 0 ? [] : pickableReleases(projectReleases, task.projectId, bound, query);
  // Releases name their repository once there is more than one to tell apart.
  const repoName = useMemo(
    () => releaseRepoNames(projectReleases, repositories),
    [projectReleases, repositories],
  );

  const options = [
    ...items.map((item) => ({
      key: `${item.kind}:${item.repo}#${item.number}`,
      disabled: item.problem !== null || linking !== null,
      item,
      release: null,
    })),
    ...releases.map((release) => ({
      key: release.id,
      disabled: offline,
      item: null,
      release,
    })),
  ];
  const enabled = options.filter((option) => !option.disabled);
  const active = enabled.some((option) => option.key === activeKey)
    ? activeKey
    : (enabled[0]?.key ?? null);
  const optionId = (key: string) => `${ids}-option-${key}`;

  async function pickItem(item: PastedGithubItem, key: string) {
    if (linking !== null) return;
    setLinking(key);
    setError(null);
    try {
      await linkGithub(task.id, task.projectId, item.url);
      haptics.success();
      focusLinks();
      onPicked();
    } catch (caught) {
      if (!(caught instanceof GithubLinkError)) throw caught;
      setError(caught.message);
    } finally {
      setLinking(null);
    }
  }
  async function toggleRelease(release: GithubRelease) {
    const bind = !bound.has(release.id);
    setError(null);
    haptics.selection();
    // The links behind the picker turn to what it changes.
    if (bind) focusLinks();
    try {
      await setReleaseBinding(task.projectId, release.id, task.id, bind);
    } catch (caught) {
      if (!(caught instanceof ReleaseBindingError)) throw caught;
      setError(caught.message);
    }
  }
  function pick(option: (typeof options)[number]) {
    if (option.disabled) return;
    if (option.item) void pickItem(option.item, option.key);
    else void toggleRelease(option.release);
  }
  function move(step: 1 | -1) {
    if (enabled.length === 0) return;
    const at = enabled.findIndex((option) => option.key === active);
    const next = enabled[(at + step + enabled.length) % enabled.length]!;
    setActiveKey(next.key);
    document.getElementById(optionId(next.key))?.scrollIntoView?.({ block: 'nearest' });
  }

  const note = offline
    ? 'You are offline. GitHub links and releases can be changed once you are connected.'
    : repositories?.length === 0
      ? 'Connect the project to a repository in its settings to link pull requests and issues.'
      : null;
  const empty = searching
    ? githubText.test(query.trim()) && canPaste && repositories
      ? namesGithubRepository(query)
        ? followedRepositoriesText(repositories)
        : projectReleases.length > 0
          ? 'Only pull requests, issues and the releases of this project can be linked.'
          : 'Only pull requests and issues can be linked.'
      : projectReleases.length > 0
        ? `No releases match “${query.trim()}”.`
        : 'Nothing to link by that name.'
    : repositories?.length === 1
      ? `Paste the address of a pull request or issue from ${repositories[0]}, or its number, such as #123.`
      : repositories && repositories.length > 1
        ? `Paste the address of a pull request or issue from ${
            repositories.length > REPOSITORIES_NAMED
              ? 'a repository this project follows'
              : listRepositories(repositories, 'or')
          }, or its number, such as #123 or ${githubRepositoryName(repositories[0]!)}#123.`
        : 'This project has no releases yet.';

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-3 pt-2 pb-2">
      <section className="flex min-h-0 flex-1 flex-col gap-1">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h3 className="min-w-0 truncate px-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]">
            {items.length > 0
              ? 'From GitHub'
              : releases.length === 0
                ? 'GitHub'
                : searching
                  ? 'Matching releases'
                  : 'Releases'}
          </h3>
          {onClose && (
            <IconButton
              label="Close"
              tooltip={false}
              className="-my-1 -mr-1 size-8 shrink-0 text-muted-foreground [&_svg]:size-4"
              onClick={onClose}
            >
              <X />
            </IconButton>
          )}
        </div>
        <ScrollBox
          viewportRef={list}
          viewportProps={{
            id: `${ids}-list`,
            role: 'listbox',
            'aria-label': 'GitHub items to link',
            'aria-multiselectable': true,
          }}
          className="max-h-[min(15rem,35dvh)] flex-1 [--scrollbar-inset:0.25rem]"
        >
          <div className="mt-auto flex flex-col gap-0.5">
            {options.map((option) =>
              option.item ? (
                <ItemOption
                  key={option.key}
                  id={optionId(option.key)}
                  item={option.item}
                  nameRepo={nameItemRepos}
                  active={option.key === active}
                  disabled={option.disabled}
                  linking={linking === option.key}
                  onHover={() => setActiveKey(option.key)}
                  onPick={() => pick(option)}
                />
              ) : (
                <ReleaseOption
                  key={option.key}
                  id={optionId(option.key)}
                  release={option.release}
                  query={query}
                  bound={bound.has(option.release.id)}
                  repoName={repoName?.(option.release.repo) ?? null}
                  active={option.key === active}
                  disabled={option.disabled}
                  onHover={() => setActiveKey(option.key)}
                  onPick={() => pick(option)}
                />
              ),
            )}
            {options.length === 0 && (
              <p
                role="status"
                className="px-1 py-3 text-muted-foreground text-sm [overflow-wrap:anywhere]"
              >
                {empty}
              </p>
            )}
          </div>
        </ScrollBox>
      </section>
      {error && (
        <p role="alert" className="shrink-0 px-1 text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex shrink-0 flex-col gap-2.5 border-foreground/[0.07] border-t pt-2.5">
        {note && (
          <p data-github-note="" className="px-1 text-muted-foreground text-xs">
            {note}
          </p>
        )}
        <PickerField
          inputRef={input}
          aria-label="Find on GitHub"
          listId={`${ids}-list`}
          activeId={active ? optionId(active) : undefined}
          placeholder={
            !canPaste
              ? 'Search releases'
              : projectReleases.length > 0
                ? 'Paste a PR or issue, or search releases'
                : 'Paste a pull request or issue, or #123'
          }
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setActiveKey(null);
            setError(null);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              move(event.key === 'ArrowDown' ? 1 : -1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const chosen = options.find((option) => option.key === active);
              if (chosen && !event.repeat) pick(chosen);
            }
          }}
        />
      </div>
    </div>
  );
}

const row =
  'flex min-h-[3.25rem] w-full min-w-0 shrink-0 items-center gap-3 rounded-xl px-3 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-foreground/[0.05] disabled:cursor-default disabled:hover:bg-transparent data-active:bg-foreground/[0.07]';

type OptionProps = {
  id: string;
  active: boolean;
  disabled: boolean;
  onHover(): void;
  onPick(): void;
};

/** A pull request or issue the text names, which picking links to the task. */
function ItemOption({
  id,
  item,
  nameRepo,
  active,
  disabled,
  linking,
  onHover,
  onPick,
}: OptionProps & { item: PastedGithubItem; nameRepo: boolean; linking: boolean }) {
  const blocked = item.problem !== null;
  const details =
    item.problem ?? (nameRepo ? [item.repo, item.title].filter(Boolean).join(' · ') : null);
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={false}
      aria-disabled={disabled || undefined}
      data-active={active || undefined}
      data-github-option={item.kind}
      disabled={disabled}
      tabIndex={-1}
      onPointerDown={(event) => event.preventDefault()}
      onPointerMove={disabled ? undefined : onHover}
      onClick={onPick}
      className={row}
    >
      <GithubStateIcon
        link={{ kind: item.kind, state: 'open' }}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn('truncate text-sm', blocked && 'text-muted-foreground')}>
          {linking
            ? 'Linking…'
            : `Link ${githubKindLabel[item.kind].toLowerCase()} #${item.number}`}
        </span>
        <span className="truncate text-muted-foreground text-xs">
          {details ?? item.title ?? item.repo}
        </span>
      </span>
    </button>
  );
}

/** A release or tag of the project, marked while the task is bound to it. */
function ReleaseOption({
  id,
  release,
  query,
  bound,
  repoName,
  active,
  disabled,
  onHover,
  onPick,
}: OptionProps & {
  release: GithubRelease;
  query: string;
  bound: boolean;
  repoName: string | null;
}) {
  const qualifier = releaseQualifier(release);
  const details = [
    release.name && release.name !== release.tagName ? release.name : null,
    qualifier,
    release.publishedAt && publishedOn(release.publishedAt),
    repoName,
  ].filter(Boolean);
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={bound}
      aria-disabled={disabled || undefined}
      data-active={active || undefined}
      data-release-option={release.tagName}
      disabled={disabled}
      tabIndex={-1}
      onPointerDown={(event) => event.preventDefault()}
      onPointerMove={disabled ? undefined : onHover}
      onClick={onPick}
      className={row}
    >
      <span
        data-color={releaseShipped(release) ? 'green' : 'gray'}
        className="flex shrink-0 text-tint-accent"
      >
        <Rocket aria-hidden className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm tabular-nums">
          <Highlighted segments={highlight(release.tagName, query)} />
        </span>
        {details.length > 0 && (
          <span className="truncate text-muted-foreground text-xs">{details.join(' · ')}</span>
        )}
      </span>
      {bound && <Check aria-hidden className="size-4 shrink-0" />}
    </button>
  );
}
