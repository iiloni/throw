import {
  type GithubItem,
  type GithubItemsGap,
  type GithubRelease,
  sameGithubRepository,
  type Task,
  type TaskGithubLink,
} from '@throw/shared';
import { Check, Rocket, X } from 'lucide-react';
import { Fragment, useId, useMemo, useRef, useState } from 'react';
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
  type GithubItemsQuestion,
  type GithubItemsState,
  GithubLinkError,
  githubItemMatches,
  githubItemQuestion,
  githubKindLabel,
  githubRepositoryName,
  githubShorthand,
  githubTone,
  linkGithub,
  listRepositories,
  namesGithubRepository,
  type PastedGithubItem,
  pastedGithubItems,
  useGithubItems,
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
/** Recent items offered before anything is typed, above the releases. */
const RECENT_SHOWN = 12;
const RECENT: GithubItemsQuestion = { mode: 'recent' };

const publishedOn = (date: string) =>
  new Date(date).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** A pull request or issue the picker offers, from GitHub or from what was typed. */
type ItemRow = {
  key: string;
  repo: string;
  kind: TaskGithubLink['kind'];
  number: number;
  url: string;
  /** Unknown for a number or address GitHub has not been asked about. */
  title: string | null;
  state: TaskGithubLink['state'] | null;
  /** Why it cannot be linked here. */
  problem: string | null;
  linked: boolean;
};

const rowKey = (item: { kind: string; repo: string; number: number }) =>
  `${item.kind}:${item.repo.toLowerCase()}#${item.number}`;

/**
 * Links the task to GitHub, apart from its relations to other tasks: a pull request or issue
 * of a repository the project follows, or the project's releases, which a tap binds the task to
 * or takes it out of. It opens on the followed repositories' recently updated pull requests and
 * issues, open ones first, above the releases; typing filters those at once and then adds what
 * GitHub's search finds (THR-175). An address or number names one item, which GitHub is asked
 * for, or, where it cannot say (no token, an older server, its rate limit), is offered as typed,
 * in each followed repository when there are several. Linking an item closes the picker, as it
 * does in the relation picker; releases stay open to show what is chosen. Everything here is
 * online only, since the server makes the rows (ADR 0017).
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
  const searching = query.trim() !== '';
  const question = canPaste ? githubItemQuestion(query) : null;
  const recent = useGithubItems(task.projectId, canPaste ? RECENT : null);
  const typed = useGithubItems(task.projectId, question);
  // Items name their repository once there is more than one to tell apart.
  const nameItemRepos = (repositories?.length ?? 0) > 1;
  const followed = (repo: string) =>
    repositories?.find((repository) => sameGithubRepository(repository, repo));
  const linkedHere = (item: { repo: string; kind: string; number: number }) =>
    shownLinks.some(
      (link) =>
        sameGithubRepository(link.repo, item.repo) &&
        link.kind === item.kind &&
        link.number === item.number,
    );
  const fromGithub = (item: GithubItem): ItemRow => ({
    key: rowKey(item),
    repo: followed(item.repo) ?? item.repo,
    kind: item.kind,
    number: item.number,
    url: item.url,
    title: item.title,
    state: item.state,
    problem: null,
    linked: linkedHere(item),
  });
  const fromPasted = (item: PastedGithubItem): ItemRow => {
    const linked = linkedHere(item);
    return {
      key: rowKey(item),
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      url: item.url,
      title: item.title,
      state: null,
      problem: linked ? null : item.problem,
      linked,
    };
  };
  // Items of repositories the project no longer follows, or answers to an older question.
  const offered = (items: readonly GithubItem[]) =>
    items.filter((item) => followed(item.repo) !== undefined);

  const pasted =
    canPaste && repositories ? pastedGithubItems(query, repositories, shownLinks, known) : [];
  let rows: ItemRow[] = [];
  /** A number GitHub is being asked about, before anything can be offered for it. */
  let lookingUp = false;
  /** Repositories GitHub says have no item of the number typed. */
  let missingIn: string[] = [];
  if (question?.mode === 'number') {
    const answered = typed.status === 'ready' ? offered(typed.items) : [];
    const recentItems = offered(recent.items);
    const address = !githubShorthand(query);
    const byRepo = new Map<string, PastedGithubItem[]>();
    for (const item of pasted) {
      const group = byRepo.get(item.repo.toLowerCase());
      if (group) group.push(item);
      else byRepo.set(item.repo.toLowerCase(), [item]);
    }
    for (const group of byRepo.values()) {
      const first = group[0]!;
      const repoFollowed = followed(first.repo);
      const found = [...answered, ...recentItems].find(
        (item) =>
          sameGithubRepository(item.repo, first.repo) &&
          item.number === first.number &&
          (!address || item.kind === first.kind),
      );
      if (found && repoFollowed) rows.push(fromGithub(found));
      else if (address || !repoFollowed) rows.push(...group.map(fromPasted));
      else if (typed.status === 'loading') lookingUp = true;
      else if (
        typed.status === 'ready' &&
        !typed.gaps.some((gap) => sameGithubRepository(gap.repo, first.repo))
      )
        missingIn.push(repoFollowed);
      else rows.push(...group.map(fromPasted));
    }
    if (rows.length > 0) {
      lookingUp = false;
      missingIn = [];
    }
  } else if (question?.mode === 'search') {
    const text = question.text;
    const local = offered(recent.items).filter((item) => githubItemMatches(item, text));
    const shown = new Set(local.map(rowKey));
    const found =
      typed.status === 'ready'
        ? offered(typed.items).filter((item) => !shown.has(rowKey(item)))
        : [];
    rows = [...local, ...found].map(fromGithub);
  } else if (!searching) {
    rows = offered(recent.items).slice(0, RECENT_SHOWN).map(fromGithub);
  }
  const naming = question?.mode === 'number';
  const releases = naming ? [] : pickableReleases(projectReleases, task.projectId, bound, query);
  // Releases name their repository once there is more than one to tell apart.
  const repoName = useMemo(
    () => releaseRepoNames(projectReleases, repositories),
    [projectReleases, repositories],
  );
  const searchable =
    recent.status === 'ready' &&
    (repositories ?? []).some(
      (repository) =>
        !recent.gaps.some(
          (gap) => sameGithubRepository(gap.repo, repository) && gap.reason !== 'issues',
        ),
    );
  /** Whether no repository answered, each for a reason in `reasons`. */
  const unanswered = (state: GithubItemsState, reasons: readonly GithubItemsGap['reason'][]) =>
    state.status === 'ready' &&
    (repositories?.length ?? 0) > 0 &&
    (repositories ?? []).every((repository) =>
      state.gaps.some(
        (gap) => sameGithubRepository(gap.repo, repository) && reasons.includes(gap.reason),
      ),
    );
  const githubQuiet = canPaste && unanswered(recent, ['limited', 'unavailable']);
  /** A search GitHub never ran, where saying nothing matches would mislead. */
  const searchRefused =
    question?.mode === 'search' && unanswered(typed, ['limited', 'unavailable', 'token']);
  const searchWithoutToken = question?.mode === 'search' && unanswered(typed, ['token']);

  const options = [
    ...rows.map((item) => ({
      key: item.key,
      disabled: item.problem !== null || item.linked || linking !== null,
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

  async function pickItem(item: ItemRow) {
    if (linking !== null) return;
    setLinking(item.key);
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
    if (option.item) void pickItem(option.item);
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
      : githubQuiet
        ? 'GitHub is not answering searches just now. Paste an address or a number instead.'
        : null;
  const number = question?.mode === 'number' ? question.number : null;
  const empty = searching
    ? lookingUp
      ? `Looking for #${number} on GitHub…`
      : missingIn.length > 0
        ? `GitHub has no #${number} in ${listRepositories(missingIn, 'or')}.`
        : githubText.test(query.trim()) && canPaste && repositories
          ? namesGithubRepository(query)
            ? followedRepositoriesText(repositories)
            : projectReleases.length > 0
              ? 'Only pull requests, issues and the releases of this project can be linked.'
              : 'Only pull requests and issues can be linked.'
          : question?.mode === 'search' && typed.status === 'loading'
            ? 'Searching GitHub…'
            : searchRefused && !searchWithoutToken
              ? `GitHub could not be searched just now${projectReleases.length > 0 ? ', and no releases match' : ''}. Paste an address or a number instead.`
              : question?.mode === 'search' && typed.status === 'ready' && !searchRefused
                ? `Nothing on GitHub${projectReleases.length > 0 ? ' or in releases' : ''} matches “${query.trim()}”.`
                : projectReleases.length > 0
                  ? `No releases match “${query.trim()}”.`
                  : 'Nothing to link by that name.'
    : recent.status === 'loading' && canPaste
      ? 'Loading recent pull requests and issues…'
      : repositories?.length === 1
        ? `Paste the address of a pull request or issue from ${repositories[0]}, or its number, such as #123.`
        : repositories && repositories.length > 1
          ? `Paste the address of a pull request or issue from ${
              repositories.length > REPOSITORIES_NAMED
                ? 'a repository this project follows'
                : listRepositories(repositories, 'or')
            }, or its number, such as #123 or ${githubRepositoryName(repositories[0]!)}#123.`
          : 'This project has no releases yet.';
  const heading =
    rows.length > 0
      ? naming || pasted.length > 0
        ? 'From GitHub'
        : searching
          ? 'Matching on GitHub'
          : 'Recently updated'
      : releases.length === 0
        ? 'GitHub'
        : searching
          ? 'Matching releases'
          : 'Releases';

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-3 pt-2 pb-2">
      <section className="flex min-h-0 flex-1 flex-col gap-1">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <h3 className="min-w-0 truncate px-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]">
            {heading}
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
            {options.map((option, index) =>
              option.item ? (
                <ItemOption
                  key={option.key}
                  id={optionId(option.key)}
                  item={option.item}
                  query={question?.mode === 'search' ? question.text : ''}
                  nameRepo={nameItemRepos}
                  active={option.key === active}
                  disabled={option.disabled}
                  linking={linking === option.key}
                  onHover={() => setActiveKey(option.key)}
                  onPick={() => pick(option)}
                />
              ) : (
                <Fragment key={option.key}>
                  {index > 0 && options[index - 1]!.item && (
                    <div
                      role="presentation"
                      className="px-1 pt-2.5 pb-1 font-semibold text-[0.6875rem] text-muted-foreground uppercase tracking-[0.06em]"
                    >
                      {searching ? 'Matching releases' : 'Releases'}
                    </div>
                  )}
                  <ReleaseOption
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
                </Fragment>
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
              : searchable
                ? projectReleases.length > 0
                  ? 'Search pull requests, issues and releases'
                  : 'Search or paste a pull request or issue'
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

/**
 * A pull request or issue, which picking links to the task: its state, title and number when
 * GitHub has told them, or what the typed text names. One already linked is marked.
 */
function ItemOption({
  id,
  item,
  query,
  nameRepo,
  active,
  disabled,
  linking,
  onHover,
  onPick,
}: OptionProps & { item: ItemRow; query: string; nameRepo: boolean; linking: boolean }) {
  const blocked = item.problem !== null;
  const told = item.title !== null && item.state !== null;
  const details = told
    ? [`${githubKindLabel[item.kind]} #${item.number}`, nameRepo ? item.repo : null, item.problem]
        .filter(Boolean)
        .join(' · ')
    : (item.problem ??
      (nameRepo ? [item.repo, item.title].filter(Boolean).join(' · ') : null) ??
      item.title ??
      item.repo);
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={item.linked}
      aria-disabled={disabled || undefined}
      data-active={active || undefined}
      data-github-option={item.kind}
      data-github-linked={item.linked || undefined}
      disabled={disabled}
      tabIndex={-1}
      onPointerDown={(event) => event.preventDefault()}
      onPointerMove={disabled ? undefined : onHover}
      onClick={onPick}
      className={row}
    >
      <span
        data-color={
          item.state
            ? githubTone({ kind: item.kind, state: item.state, checksSummary: null })
            : undefined
        }
        className={cn('flex shrink-0', item.state ? 'text-tint-accent' : 'text-muted-foreground')}
      >
        <GithubStateIcon
          link={{ kind: item.kind, state: item.state ?? 'open' }}
          className="size-4"
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn('truncate text-sm', blocked && 'text-muted-foreground')}>
          {linking ? (
            'Linking…'
          ) : told && item.title !== null ? (
            <Highlighted segments={highlight(item.title, query)} />
          ) : (
            `Link ${githubKindLabel[item.kind].toLowerCase()} #${item.number}`
          )}
        </span>
        <span className="truncate text-muted-foreground text-xs tabular-nums">{details}</span>
      </span>
      {item.linked && (
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
          <Check aria-hidden className="size-4" />
          Linked
        </span>
      )}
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
