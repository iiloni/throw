import { attachmentKind, type Description, findBareUrls, taskTitleSchema } from '@throw/shared';
import type { IncomingShare } from './shareInbox';

/** What the capture window opens with for a share. */
export type ShareDraft = {
  /** The share's id, and that of the task it becomes. */
  id: string;
  title: string;
  /** Plain text for the description, a paragraph per line. */
  notes: string;
};

const MAX_TITLE = 500;

function shortTitle(text: string) {
  if (taskTitleSchema.safeParse(text).success) return text;
  const cut = text.slice(0, MAX_TITLE - 1).replace(/\p{Cs}$/u, '');
  // At a word, unless the last one is as long as a sentence.
  const words = cut.replace(/\s+\S*$/, '');
  return `${words.length > MAX_TITLE / 2 ? words : cut}…`;
}

/** The addresses in `text`, on lines of their own, but for those `rest` has already. */
function linksMissing(text: string, rest: string) {
  const there = new Set(findBareUrls(rest).map(({ url }) => url));
  return [...new Set(findBareUrls(text).map(({ url }) => url))].filter((url) => !there.has(url));
}

/**
 * Splits what was shared into a task's title and description. The title is the one that was sent,
 * or else the first line. Whatever does not fit there, and every link, goes in the description.
 */
export function shareDraft({
  id,
  title,
  text,
  url,
}: Pick<IncomingShare, 'id' | 'title' | 'text' | 'url'>): ShareDraft {
  const link = url.trim();
  const sent = `${title}\n${text}`;
  const isWeb = findBareUrls(link).some((found) => found.url === link);
  const there = isWeb
    ? findBareUrls(sent).some((found) => found.url === link)
    : sent.includes(link);
  const lines = [text.trim(), there ? '' : link].filter(Boolean).join('\n').split('\n');
  const sentTitle = title.replace(/\s+/g, ' ').trim();
  const first = (lines[0] ?? '').replace(/\s+/g, ' ').trim();
  // Many apps start the text with the title they also send.
  const isFirstLine = !sentTitle || sentTitle === first;
  const heading = sentTitle || first;
  const rest = (isFirstLine ? lines.slice(1) : lines).join('\n').trim();

  // "Some words https://…" is titled by its words.
  const last = findBareUrls(heading).at(-1);
  const words =
    last && last.index + last.url.length === heading.length
      ? heading.slice(0, last.index).replace(/[\s:–—|-]+$/, '')
      : '';
  const name = words || heading;
  const short = shortTitle(name);
  const above = short === name ? linksMissing(heading, rest).join('\n') : heading;
  return { id, title: short, notes: [above, rest].filter(Boolean).join('\n') };
}

const kindNames = { image: 'images', video: 'videos', audio: 'recordings', file: 'files' };

/** What a task is called that is only files, unless the person gives it a title. */
export function titleForFiles(files: readonly { name: string; type: string }[]): string {
  const [first] = files;
  if (!first) return '';
  if (files.length === 1) return shortTitle(first.name.replace(/(?<=.)\.[^.\s]{1,10}$/, ''));
  const kinds = new Set(files.map(({ type }) => attachmentKind(type)));
  const [kind = 'file'] = kinds;
  return `${files.length} ${kindNames[kinds.size === 1 ? kind : 'file']}`;
}

/** Shared text as a description: only its web addresses become more than text. */
export function plainDescription(text: string): Description {
  const blocks = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const content: Record<string, unknown>[] = [];
      const words = (value: string) => {
        if (value) content.push({ type: 'text', text: value, styles: {} });
      };
      let end = 0;
      for (const { index, url } of findBareUrls(line)) {
        words(line.slice(end, index));
        content.push({
          type: 'link',
          href: url,
          content: [{ type: 'text', text: url, styles: {} }],
        });
        end = index + url.length;
      }
      words(line.slice(end));
      return { type: 'paragraph', content };
    });
  return blocks.length > 0 ? blocks : null;
}
