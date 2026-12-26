import { fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useFileTarget } from './useFileTarget';

const task = vi.fn();
const comment = vi.fn();
const png = () => new File(['x'], 'a.png', { type: 'image/png' });
const data = (files = [png()], text = '') => ({
  files,
  items: [],
  types: files.length ? ['Files'] : ['text/plain'],
  getData: () => text,
});

function Zones({ inert = false, enabled = true }: { inert?: boolean; enabled?: boolean }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const overTask = useFileTarget(outer, { enabled, isPage: true, onFiles: task });
  const overComment = useFileTarget(inner, { enabled, onFiles: comment });
  return (
    <div>
      <div inert={inert}>
        <div ref={outer} data-file-target="" data-testid="task" data-over={overTask}>
          <input aria-label="Title" />
          <div ref={inner} data-file-target="" data-testid="comment" data-over={overComment}>
            <input aria-label="Comment" />
          </div>
        </div>
      </div>
      <div data-testid="outside" />
    </div>
  );
}
const over = (id: string) => screen.getByTestId(id).dataset.over;
/** Whether the event was taken, which keeps the editor and the browser from acting on it. */
const taken = (done: boolean) => !done;

beforeEach(() => vi.clearAllMocks());

it('gives files to the innermost place under the pointer', () => {
  render(<Zones />);
  const title = screen.getByRole('textbox', { name: 'Title' });
  const text = screen.getByRole('textbox', { name: 'Comment' });
  expect(taken(fireEvent.dragOver(title, { dataTransfer: data() }))).toBe(true);
  expect([over('task'), over('comment')]).toEqual(['true', 'false']);
  fireEvent.dragOver(text, { dataTransfer: data() });
  expect([over('task'), over('comment')]).toEqual(['false', 'true']);
  fireEvent.drop(text, { dataTransfer: data() });
  expect(comment).toHaveBeenCalledTimes(1);
  expect(task).not.toHaveBeenCalled();
  expect(over('comment')).toBe('false');
});

it('takes pasted files, also with nothing focused, and leaves pasted text alone', () => {
  render(<Zones />);
  expect(
    taken(
      fireEvent.paste(screen.getByRole('textbox', { name: 'Title' }), { clipboardData: data() }),
    ),
  ).toBe(true);
  fireEvent.paste(document.body, { clipboardData: data() });
  expect(task).toHaveBeenCalledTimes(2);
  expect(taken(fireEvent.paste(document.body, { clipboardData: data([], 'words') }))).toBe(false);
  fireEvent.paste(screen.getByRole('textbox', { name: 'Comment' }), { clipboardData: data() });
  expect(comment).toHaveBeenCalledTimes(1);
});

it('keeps a file dropped beside every target from replacing the app', () => {
  render(<Zones />);
  expect(taken(fireEvent.drop(screen.getByTestId('outside'), { dataTransfer: data() }))).toBe(true);
  expect(task).not.toHaveBeenCalled();
});

it('ignores drags that began in the page, and text', () => {
  render(<Zones />);
  const title = screen.getByRole('textbox', { name: 'Title' });
  fireEvent.dragStart(title);
  expect(taken(fireEvent.dragOver(title, { dataTransfer: data() }))).toBe(false);
  fireEvent.dragEnd(title);
  expect(taken(fireEvent.dragOver(title, { dataTransfer: data([]) }))).toBe(false);
  expect(over('task')).toBe('false');
  // Text moved within the page, whose element is gone before it could say that it ended.
  fireEvent.dragStart(title);
  fireEvent.drop(title, { dataTransfer: data([]) });
  expect(taken(fireEvent.dragOver(title, { dataTransfer: data() }))).toBe(true);
});

it('takes nothing while it cannot be reached or cannot attach', () => {
  const { rerender } = render(<Zones inert />);
  fireEvent.paste(document.body, { clipboardData: data() });
  rerender(<Zones enabled={false} />);
  fireEvent.paste(document.body, { clipboardData: data() });
  expect(task).not.toHaveBeenCalled();
});
