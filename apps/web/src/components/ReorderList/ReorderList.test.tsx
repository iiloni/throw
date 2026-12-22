import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ReorderList } from './ReorderList';

const rows = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
  { id: 'c', name: 'Gamma' },
];

function show(move = vi.fn()) {
  render(
    <ReorderList label="Order" items={rows} move={move}>
      {(row) => <span>{row.name}</span>}
    </ReorderList>,
  );
  return move;
}
const order = () =>
  within(screen.getByRole('list', { name: 'Order' }))
    .getAllByRole('listitem')
    .map((row) => row.textContent);

it('gives each row a handle that the arrow keys move, and says where it went', () => {
  const move = show();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Alpha' }), { key: 'ArrowDown' });
  expect(move).toHaveBeenCalledExactlyOnceWith('a', rows[1], rows[2]);
  expect(order()).toEqual(['Beta', 'Alpha', 'Gamma']);
  expect(screen.getByText('Alpha, 2 of 3')).toBeInTheDocument();
});

it('leaves other keys alone, and a row at the end where it is', () => {
  const move = show();
  const handle = screen.getByRole('button', { name: 'Reorder Gamma' });
  fireEvent.keyDown(handle, { key: 'ArrowDown' });
  fireEvent.keyDown(handle, { key: 'Enter' });
  expect(move).not.toHaveBeenCalled();
  expect(order()).toEqual(['Alpha', 'Beta', 'Gamma']);
});
