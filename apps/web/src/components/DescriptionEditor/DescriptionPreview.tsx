import { type Description, parseMentionHref } from '@throw/shared';
import { Copy, Download } from 'lucide-react';
import type { ReactNode, Ref } from 'react';
import { useTaskReferences } from '@/components/TaskReferences/TaskReferences';
import { splitTaskReferences } from '@/lib/taskReferences';
import { cn } from '@/lib/utils';
import { codeLanguageIconProps, codeLanguageName } from './codeLanguages';
import { mentionAttributes } from './mentionAttributes';

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => value !== null && typeof value === 'object';

/** The category of the task a reference names, or undefined where it names none. */
type Resolve = (identifier: string) => string | undefined;

/** Plain text with its task references drawn as the editor draws them (taskReferencePlugin). */
function referenced(text: string, resolve: Resolve | null): ReactNode {
  if (!resolve) return text;
  const segments = splitTaskReferences(text, (identifier) => resolve(identifier) !== undefined);
  if (segments.length === 1 && segments[0]!.kind === 'text') return text;
  return segments.map((segment, index) =>
    segment.kind === 'text' ? (
      segment.text
    ) : (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: the segments of one fixed string
        key={index}
        className="task-ref"
        data-task-ref={segment.identifier}
        data-category={resolve(segment.identifier)}
      >
        {segment.text}
      </span>
    ),
  );
}

// Catch's NotePreview, narrowed to description text. Links stay inert during the morph, and
// so do task references.
function inline(content: unknown, resolve: Resolve | null, key = 0): ReactNode {
  if (typeof content === 'string') return referenced(content, resolve);
  if (Array.isArray(content)) return content.map((item, index) => inline(item, resolve, index));
  if (!object(content)) return null;
  const mentioned = content.type === 'link' ? parseMentionHref(content.href) : null;
  if (mentioned) {
    // A mention, drawn as the editor draws it (mentionPlugin).
    const { class: className, ...data } = mentionAttributes(mentioned);
    return (
      <span key={key} className={className} {...data}>
        {inline(content.content, null)}
      </span>
    );
  }
  if (content.type === 'link')
    return (
      <span key={key} className="underline">
        {inline(content.content, null)}
      </span>
    );
  if (typeof content.text !== 'string') return null;
  const styles = object(content.styles) ? content.styles : {};
  return (
    <span
      key={key}
      className={cn(
        Boolean(styles.bold) && 'font-bold',
        Boolean(styles.italic) && 'italic',
        Boolean(styles.underline) && 'underline',
        Boolean(styles.strike) && 'line-through',
        Boolean(styles.code) &&
          'rounded-[0.375em] bg-foreground/10 px-[0.4em] pt-[0.12em] pb-[0.05em] font-mono text-[0.9em]',
      )}
    >
      {styles.code ? content.text : referenced(content.text, resolve)}
    </span>
  );
}

/** Inline content with nothing to draw, which the editor still gives a line. */
const blank = (content: unknown) =>
  content === undefined ||
  content === null ||
  content === '' ||
  (Array.isArray(content) && content.length === 0);

/** A table cell is its inline content, bare or wrapped as a `tableCell` with its own spans. */
function cell(value: unknown) {
  if (!object(value) || value.type !== 'tableCell') return { content: value, props: {} as Json };
  return { content: value.content, props: object(value.props) ? value.props : {} };
}

const span = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 1 ? value : undefined;

// BlockNote's table view (prosemirror-tables' `TableView` with its 120 px default cells): a
// column keeps a width the user dragged it to, and every other column holds at least 120 px.
const DEFAULT_CELL_WIDTH = 120;

function table(content: Json, resolve: Resolve | null) {
  const rows = (Array.isArray(content.rows) ? content.rows : []).filter(object);
  const widths = Array.isArray(content.columnWidths) ? content.columnWidths : [];
  const columns = Math.max(
    widths.length,
    ...rows.map((row) =>
      (Array.isArray(row.cells) ? row.cells : []).reduce<number>(
        (total, value) => total + (span(cell(value).props.colspan) ?? 1),
        0,
      ),
    ),
  );
  const width = (index: number) => {
    const value = widths[index];
    return typeof value === 'number' && value > 0 ? value : undefined;
  };
  const fixed = Array.from({ length: columns }, (_, index) => width(index));
  // Each cell's column in the grid, past the cells spanning into its row from above.
  const taken = new Map<number, Set<number>>();
  const grid = rows.map((row, rowIndex) => {
    let column = 0;
    return (Array.isArray(row.cells) ? row.cells : []).map((value) => {
      const { content, props } = cell(value);
      while (taken.get(rowIndex)?.has(column)) column++;
      const colspan = span(props.colspan) ?? 1;
      const rowspan = span(props.rowspan) ?? 1;
      for (let below = 1; below < rowspan; below++)
        for (let across = 0; across < colspan; across++) {
          const row = taken.get(rowIndex + below) ?? new Set<number>();
          row.add(column + across);
          taken.set(rowIndex + below, row);
        }
      const at = column;
      column += colspan;
      return { content, props, column: at };
    });
  });
  const headerRows = typeof content.headerRows === 'number' ? content.headerRows : 0;
  const headerCols = typeof content.headerCols === 'number' ? content.headerCols : 0;
  return (
    <div>
      <div className="description-table">
        <table
          style={
            fixed.every((value) => value !== undefined)
              ? undefined
              : {
                  minWidth: fixed.reduce<number>(
                    (total, value) => total + (value ?? DEFAULT_CELL_WIDTH),
                    0,
                  ),
                }
          }
        >
          <colgroup>
            {fixed.map((value, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a table's columns have no ids
              <col key={index} style={value ? { width: value } : undefined} />
            ))}
          </colgroup>
          <tbody>
            {grid.map((cells, rowIndex) => (
              <tr key={String(rows[rowIndex]!.id ?? rowIndex)}>
                {cells.map(({ content, props, column }, index) => {
                  const Cell = rowIndex < headerRows || index < headerCols ? 'th' : 'td';
                  const colspan = span(props.colspan);
                  return (
                    <Cell
                      // biome-ignore lint/suspicious/noArrayIndexKey: a row's cells have no ids
                      key={index}
                      colSpan={colspan}
                      rowSpan={span(props.rowspan)}
                      // BlockNote gives a cell its columns' widths when one was set, or when it
                      // spans several, and only a cell without them keeps the default minimum.
                      data-colwidth={colspan || width(column) ? '' : undefined}
                    >
                      <p>{blank(content) ? null : inline(content, resolve)}</p>
                    </Cell>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Where a block sits under bullets, which picks its own bullet as BlockNote's CSS does. */
type Nesting = { underBullet: boolean; bulletAbove: boolean };

function block(
  row: Json,
  index: number,
  resolve: Resolve | null,
  number: number,
  nesting: Nesting,
): ReactNode {
  const props = object(row.props) ? row.props : {};
  // Code is about its characters: a reference written in it stays text, as in the editor.
  const text = blank(row.content) ? (
    <br />
  ) : (
    inline(row.content, row.type === 'codeBlock' ? null : resolve)
  );
  let body: ReactNode;
  switch (row.type) {
    case 'heading':
      body = (
        <h3
          className="pt-[18px]! font-bold font-display"
          style={{
            fontSize:
              (
                { 1: '3em', 2: '2em', 3: '1.3em', 4: '1em', 5: '0.9em', 6: '0.8em' } as Record<
                  number,
                  string
                >
              )[Number(props.level)] ?? '1.3em',
          }}
        >
          {text}
        </h3>
      );
      break;
    case 'checkListItem':
      // Drawn by the rule that draws the editor's checkbox, without an input to find or focus.
      body = (
        <div className="description-checklist">
          <div>
            <span
              aria-hidden
              className={cn('description-checkbox', Boolean(props.checked) && 'is-checked')}
            />
          </div>
          <p className={cn(Boolean(props.checked) && 'line-through')}>{text}</p>
        </div>
      );
      break;
    case 'bulletListItem':
      body = (
        <p className="description-list">
          <span aria-hidden className="description-list-marker">
            {!nesting.underBullet ? '•' : nesting.bulletAbove ? '▪︎' : '◦'}
          </span>
          <span>{text}</span>
        </p>
      );
      break;
    case 'numberedListItem':
      body = (
        <p className="description-list">
          <span aria-hidden className="description-list-marker">
            {number}.
          </span>
          <span>{text}</span>
        </p>
      );
      break;
    case 'quote':
      body = <blockquote className="description-quote">{text}</blockquote>;
      break;
    case 'codeBlock':
      body = (
        <div className="description-code-block">
          <div className="description-code-toolbar glass">
            <div className="description-code-language">
              <span>
                <span
                  aria-hidden
                  className="code-language-icon"
                  {...codeLanguageIconProps(props.language)}
                />
                <span className="description-code-label truncate">
                  {codeLanguageName(props.language)}
                </span>
              </span>
            </div>
            <span aria-hidden className="description-code-action">
              <Copy />
            </span>
            <span aria-hidden className="description-code-action">
              <Download />
            </span>
          </div>
          <pre>
            <code>{text}</code>
          </pre>
        </div>
      );
      break;
    case 'divider':
      body = (
        <div className="flex">
          <hr className="description-divider" />
        </div>
      );
      break;
    case 'table':
      body = table(object(row.content) ? row.content : {}, resolve);
      break;
    case 'paragraph':
      body = <p>{text}</p>;
      break;
    default:
      return null;
  }
  return (
    <div key={String(row.id ?? index)} className="description-preview-block">
      {body}
      {Array.isArray(row.children) && (
        <div className="description-preview-children">
          {blocks(row.children.filter(object), resolve, {
            underBullet: row.type === 'bulletListItem',
            bulletAbove: nesting.underBullet || nesting.bulletAbove,
          })}
        </div>
      )}
    </div>
  );
}

/** Siblings, numbered as BlockNote numbers a run of list items: from its first item's start. */
function blocks(
  rows: Json[],
  resolve: Resolve | null,
  nesting: Nesting = { underBullet: false, bulletAbove: false },
) {
  let number = 0;
  return rows.map((row, index) => {
    const props = object(row.props) ? row.props : {};
    number =
      row.type !== 'numberedListItem'
        ? 0
        : number > 0
          ? number + 1
          : typeof props.start === 'number'
            ? props.start
            : 1;
    return block(row, index, resolve, number, nesting);
  });
}

/**
 * Whether an editable description draws BlockNote's trailing block, the room below its last
 * block to click into (`trailingBlock`): it is left out once the text ends in an empty line.
 */
function trails(rows: Json[]) {
  const last = rows.at(-1)!;
  return last.type !== 'paragraph' || !blank(last.content);
}

export const DESCRIPTION_PLACEHOLDER = 'Describe the work…';

/** Match the editor's first painted text while its heavy module waits for the morph. */
export function DescriptionPreview({
  document,
  editable = false,
  placeholder = DESCRIPTION_PLACEHOLDER,
  ref,
}: {
  document: Description;
  ref?: Ref<HTMLDivElement>;
  /** The editor opens editable, with room below its text to click into. */
  editable?: boolean;
  /** What an editable editor shows in its only line while that is empty. */
  placeholder?: string;
}) {
  const references = useTaskReferences();
  const resolve: Resolve | null =
    references &&
    ((identifier) => {
      const found = references.index.resolve(references.workspaceId, identifier);
      return found && (found.status?.category ?? 'backlog');
    });
  const stored = (document ?? []).slice(0, 200).filter(object);
  // The editor opens an empty description on one empty paragraph.
  const rows = stored.length ? stored : [{ type: 'paragraph' }];
  const only = rows[0]!;
  const empty =
    rows.length === 1 &&
    only.type === 'paragraph' &&
    blank(only.content) &&
    !(Array.isArray(only.children) && only.children.length);
  return (
    <div
      ref={ref}
      className="description-preview min-h-12 whitespace-pre-wrap text-[0.9375rem] leading-[1.65]"
    >
      {editable && empty ? (
        <div className="description-preview-block">
          <div className="flex">
            <p>
              <br />
            </p>
            <span aria-hidden className="description-placeholder">
              {placeholder}
            </span>
          </div>
        </div>
      ) : (
        blocks(rows, resolve)
      )}
      {editable && trails(rows) && <div aria-hidden className="description-trailing-block" />}
    </div>
  );
}
