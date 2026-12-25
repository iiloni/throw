type Json = Record<string, unknown>;
const object = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The words of inline content: a link or mention gives the text it shows, not its address. */
function inline(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (!object(item)) return '';
      return typeof item.text === 'string' ? item.text : inline(item.content);
    })
    .join('');
}

/** A row per line and a tab between cells, which a spreadsheet takes as a table. */
const table = (content: Json) =>
  list(content.rows)
    .filter(object)
    .map((row) =>
      list(row.cells)
        .map((cell) => inline(object(cell) ? cell.content : cell).replace(/\s*\n\s*/g, ' '))
        .join('\t'),
    )
    .join('\n');

function lines(blocks: unknown[], indent: string): string[] {
  let number = 0;
  return blocks.filter(object).flatMap((block) => {
    const props = object(block.props) ? block.props : {};
    // Numbered as BlockNote numbers a run of list items: from its first item's start.
    if (block.type !== 'numberedListItem') number = 0;
    else if (number > 0) number++;
    else number = typeof props.start === 'number' ? props.start : 1;
    const marker =
      block.type === 'bulletListItem'
        ? '• '
        : block.type === 'numberedListItem'
          ? `${number}. `
          : block.type === 'checkListItem'
            ? props.checked
              ? '☑ '
              : '☐ '
            : '';
    const text =
      block.type === 'divider'
        ? '———'
        : object(block.content)
          ? table(block.content)
          : inline(block.content);
    // A line break inside an item stays under its text, past the marker.
    const hang = indent + ' '.repeat(marker.length);
    const own = text
      .split('\n')
      .map((line, index) => (index === 0 ? indent + marker : hang) + line)
      .map((line) => (line.trim() ? line : ''));
    return [...own, ...lines(list(block.children), `${indent}  `)];
  });
}

/**
 * A comment or description as a person reads it, for copying: a line for each block, lists with
 * the markers they are drawn with, code as written, and no Markdown.
 */
export function blockText(document: readonly unknown[] | null): string {
  return lines([...(document ?? [])], '')
    .join('\n')
    .replace(/^\n+|\s+$/g, '');
}
