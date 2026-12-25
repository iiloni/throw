import { mentionLink } from '@throw/shared';
import { expect, it } from 'vitest';
import { blockText } from './blockText';

const text = (value: string, styles = {}) => ({ type: 'text', text: value, styles });
const block = (type: string, value: string, extra = {}) => ({
  type,
  content: [text(value)],
  ...extra,
});

it('gives a line to each block, without Markdown for its styles, links and mentions', () => {
  expect(
    blockText([
      block('heading', 'Release notes', { props: { level: 2 } }),
      {
        type: 'paragraph',
        content: [
          mentionLink({ kind: 'agent', id: 'a', name: 'Reviewer' }),
          text(' read the '),
          { type: 'link', href: 'https://example.com', content: [text('docs')] },
          text(' twice', { bold: true }),
        ],
      },
      { type: 'paragraph', content: [] },
      block('quote', 'One\nTwo'),
      { type: 'paragraph', content: [] },
    ]),
  ).toBe('Release notes\n@Reviewer read the docs twice\n\nOne\nTwo');
});

it('keeps lists as they are drawn: numbered, checked and nested', () => {
  expect(
    blockText([
      block('numberedListItem', 'Third', { props: { start: 3 } }),
      block('numberedListItem', 'Fourth', {
        children: [block('bulletListItem', 'Inside\nit'), block('bulletListItem', 'Again')],
      }),
      block('paragraph', 'Then'),
      block('numberedListItem', 'First'),
      block('checkListItem', 'Done', { props: { checked: true } }),
      block('checkListItem', 'To do', { props: { checked: false } }),
    ]),
  ).toBe('3. Third\n4. Fourth\n  • Inside\n    it\n  • Again\nThen\n1. First\n☑ Done\n☐ To do');
});

it('keeps code as written and a table’s cells apart', () => {
  expect(
    blockText([
      block('codeBlock', 'if (a) {\n  b();\n}'),
      { type: 'divider' },
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [
            { cells: [[text('A')], [text('B')]] },
            { cells: [{ type: 'tableCell', content: [text('1')] }, [text('2')]] },
          ],
        },
      },
    ]),
  ).toBe('if (a) {\n  b();\n}\n———\nA\tB\n1\t2');
});

it('is empty for a comment without words', () => {
  expect(blockText(null)).toBe('');
  expect(blockText([{ type: 'paragraph', content: [] }])).toBe('');
});
