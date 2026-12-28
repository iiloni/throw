import { render, screen } from '@testing-library/react';
import { mentionLink } from '@throw/shared';
import { expect, it, vi } from 'vitest';
import { buildReferenceIndex } from '@/components/TaskReferences/referenceIndex';
import {
  TaskReferenceIndexContext,
  TaskReferenceScope,
} from '@/components/TaskReferences/TaskReferences';
import { DescriptionPreview } from './DescriptionPreview';

vi.mock('@/lib/collections', () => ({ signedInUserId: 'me', keepsWaitingFiles: () => {} }));

it('paints text and formatting from a BlockNote draft without loading the editor', () => {
  render(
    <DescriptionPreview
      document={[
        { type: 'paragraph', content: [{ type: 'text', text: 'A draft', styles: { bold: true } }] },
        {
          type: 'bulletListItem',
          content: 'A step',
          children: [{ type: 'paragraph', content: 'Nested detail' }],
        },
      ]}
    />,
  );
  expect(screen.getByText('A draft')).toHaveClass('font-bold');
  expect(screen.getByText('A step')).toBeVisible();
  expect(screen.getByText('Nested detail')).toBeVisible();
});
it('keeps links inert and drops media from the transition preview', () => {
  render(
    <DescriptionPreview
      document={[
        {
          type: 'paragraph',
          content: [{ type: 'link', href: 'javascript:alert(1)', content: [{ text: 'A link' }] }],
        },
        { type: 'image', props: { url: 'https://example.com/file.jpg' } },
      ]}
    />,
  );
  expect(screen.getByText('A link')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
});
it('draws resolved task references and leaves code, links and unknown keys as text', () => {
  const index = buildReferenceIndex({
    projects: [
      {
        id: 'app',
        workspaceId: 'workspace',
        name: 'App',
        color: 'teal',
        icon: null,
        position: 'a0',
        key: 'THR',
        priorityNames: ['', '', '', '', ''],
        deletedAt: null,
      },
    ],
    statuses: [],
    tasks: [1, 2].map((number) => ({
      id: `task-${number}`,
      workspaceId: 'workspace',
      projectId: 'app',
      number,
      title: `Task ${number}`,
      description: null,
      descriptionVersion: null,
      statusId: 'open',
      priority: 3 as const,
      size: null,
      position: 'a0',
      parentId: null,
      primaryTagId: null,
      closedAt: null,
      deletedAt: null,
      createdAt: '2026-11-22T00:00:00.000Z',
    })),
    tags: [],
    taskTags: [],
    relations: [],
  });
  const { container } = render(
    <TaskReferenceIndexContext.Provider value={index}>
      <TaskReferenceScope taskId="task-1">
        <DescriptionPreview
          document={[
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'See #thr-2, not #THR-9 or ', styles: {} },
                { type: 'text', text: '#THR-2', styles: { code: true } },
                { type: 'link', href: 'https://example.com', content: [{ text: '#THR-2' }] },
              ],
            },
            { type: 'codeBlock', content: [{ type: 'text', text: '#THR-2', styles: {} }] },
          ]}
        />
      </TaskReferenceScope>
    </TaskReferenceIndexContext.Provider>,
  );
  const references = [...container.querySelectorAll('[data-task-ref]')];
  expect(
    references.map((element) => [element.textContent, element.getAttribute('data-task-ref')]),
  ).toEqual([['#thr-2', 'THR-2']]);
});

it('draws mentions as the editor does, marking the one addressed to the reader', () => {
  const { container } = render(
    <DescriptionPreview
      document={[
        {
          type: 'paragraph',
          content: [
            mentionLink({ kind: 'agent', id: 'a1', name: 'Throw Orchestrator' }),
            { type: 'text', text: ', ask ', styles: {} },
            mentionLink({ kind: 'person', id: 'me', name: 'Itai' }),
            { type: 'text', text: ' or @Nobody', styles: {} },
          ],
        },
      ]}
    />,
  );
  const mentions = [...container.querySelectorAll('.mention')];
  expect(mentions.map((mention) => mention.textContent)).toEqual(['@Throw Orchestrator', '@Itai']);
  expect(mentions[0]).toHaveAttribute('data-mention', 'agent');
  expect(mentions[0]).not.toHaveAttribute('data-self');
  expect(mentions[1]).toHaveAttribute('data-self');
  expect(container).toHaveTextContent('@Throw Orchestrator, ask @Itai or @Nobody');
});

const line = (text: string) => ({ type: 'paragraph', content: text });

it('leaves an editable description the trailing room BlockNote adds below it', () => {
  const trailing = (document: Record<string, unknown>[], editable: boolean) =>
    render(<DescriptionPreview document={document} editable={editable} />).container.querySelector(
      '.description-trailing-block',
    );
  expect(trailing([line('Text')], true)).not.toBeNull();
  expect(trailing([{ type: 'divider' }], true)).not.toBeNull();
  // A posted comment is not editable, and an empty last line is already room to type in.
  expect(trailing([line('Text')], false)).toBeNull();
  expect(trailing([line('Text'), { type: 'paragraph', content: [] }], true)).toBeNull();
  expect(trailing([], true)).toBeNull();
});

it('opens an empty editable description on the editor’s empty line and placeholder', () => {
  const { container, rerender } = render(
    <DescriptionPreview document={null} editable placeholder="Write a comment…" />,
  );
  expect(container.querySelectorAll('.description-preview-block')).toHaveLength(1);
  expect(container.querySelector('.description-placeholder')).toHaveTextContent('Write a comment…');
  rerender(<DescriptionPreview document={[{ type: 'paragraph', content: '' }]} />);
  expect(container.querySelector('.description-placeholder')).toBeNull();
  expect(container.querySelector('.description-preview-block br')).not.toBeNull();
});

it('numbers each run of list items and bullets nested items as BlockNote does', () => {
  const item = (type: string, text: string, extra = {}) => ({ type, content: text, ...extra });
  const { container } = render(
    <DescriptionPreview
      document={[
        item('numberedListItem', 'One'),
        item('numberedListItem', 'Two'),
        line('Between'),
        item('numberedListItem', 'Five', { props: { start: 5 } }),
        item('numberedListItem', 'Six'),
        item('bulletListItem', 'Top', {
          children: [
            item('bulletListItem', 'Under', { children: [item('bulletListItem', 'Deep')] }),
          ],
        }),
      ]}
    />,
  );
  expect(
    [...container.querySelectorAll('.description-list-marker')].map((marker) => marker.textContent),
  ).toEqual(['1.', '2.', '5.', '6.', '•', '◦', '▪︎']);
});

it('draws a table as BlockNote does, keeping set column widths and spans', () => {
  const { container } = render(
    <DescriptionPreview
      document={[
        {
          type: 'table',
          content: {
            type: 'tableContent',
            columnWidths: [80, null, null],
            headerRows: 1,
            rows: [
              { cells: [[{ type: 'text', text: 'A' }], 'B', 'C'] },
              {
                cells: ['Left', { type: 'tableCell', props: { colspan: 2 }, content: 'Spanning' }],
              },
            ],
          },
        },
      ]}
    />,
  );
  const table = container.querySelector('table')!;
  expect(table.style.minWidth).toBe('320px');
  expect([...table.querySelectorAll('col')].map((col) => col.style.width)).toEqual([
    '80px',
    '',
    '',
  ]);
  expect(table.querySelectorAll('th')).toHaveLength(3);
  const cells = [...table.querySelectorAll('td')];
  expect(cells.map((cell) => cell.textContent)).toEqual(['Left', 'Spanning']);
  // Only a cell in a column of no set width, spanning one column, keeps the 120 px minimum.
  expect(cells.map((cell) => cell.hasAttribute('data-colwidth'))).toEqual([true, true]);
  expect(cells[1]).toHaveAttribute('colspan', '2');
  expect(table.querySelectorAll('th:not([data-colwidth])')).toHaveLength(2);
});
