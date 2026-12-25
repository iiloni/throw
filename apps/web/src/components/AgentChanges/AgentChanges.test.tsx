import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AgentChange } from '@throw/shared';
import { beforeEach, expect, test, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import { AgentChanges, type SettingWords, undoFields } from './AgentChanges';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
beforeEach(() => toast.error.mockReset());

const change = (id: number, fields: AgentChange['fields'], name = 'Orchestrator'): AgentChange => ({
  id: `0199a0a0-0000-7000-8000-00000000000${id}`,
  agent: { id: '0199a0a0-0000-7000-8000-0000000000a1', name },
  viaTokenName: 'T3 Code',
  fields,
  createdAt: '2026-12-25T07:12:00.000Z',
});
const words: SettingWords = {
  name: { label: 'Name', say: String },
  ignoreIntegrationWrites: { label: 'Ignore GitHub writes', say: String },
  enabled: { label: 'Deliveries', say: (value) => (value ? 'On' : 'Off') },
};
const off = change(2, [{ field: 'enabled', before: true, after: false }]);
const renamed = change(1, [{ field: 'name', before: 'Wake', after: 'Wake up' }], 'Reviewer');

test('undoes a change only while every setting in it still stands', () => {
  const both = change(1, [
    { field: 'statusIds', before: null, after: ['b', 'a'] },
    { field: 'enabled', before: true, after: false },
  ]);
  expect(undoFields(both, { statusIds: ['a', 'b'], enabled: false })).toEqual({
    statusIds: null,
    enabled: true,
    undoes: both.id,
  });
  expect(undoFields(both, { statusIds: ['a'], enabled: false })).toBeNull();
  expect(undoFields(both, { statusIds: ['a', 'b'], enabled: true })).toBeNull();
  // A setting this app does not know cannot be compared, so it is not offered.
  expect(undoFields(change(1, [{ field: 'later', before: 1, after: 2 }]), {})).toBeNull();
});

test('says who changed what last, and opens the old values with a way back', async () => {
  const putBack = vi.fn().mockResolvedValue(undefined);
  render(
    <AgentChanges
      changes={[off, renamed]}
      words={words}
      undo={(item) => (item === off ? putBack : null)}
    />,
  );
  const line = screen.getByRole('button', { name: /^Orchestrator changed deliveries · / });
  expect(line).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  fireEvent.click(line);
  const [first, second] = screen.getAllByRole('listitem');
  expect(first).toHaveTextContent('Orchestrator via T3 Code');
  expect(first).toHaveTextContent('Deliveries: OnOff');
  expect(second).toHaveTextContent('Name: WakeWake up');
  expect(within(second!).queryByRole('button')).not.toBeInTheDocument();
  fireEvent.click(
    within(first!).getByRole('button', { name: 'Undo Orchestrator’s change of deliveries' }),
  );
  await waitFor(() => expect(putBack).toHaveBeenCalledOnce());
  expect(toast.error).not.toHaveBeenCalled();
});

test('says when an undo fails, and offers it again', async () => {
  render(
    <AgentChanges
      changes={[off]}
      words={words}
      undo={() => () => Promise.reject(new Error('offline'))}
    />,
  );
  fireEvent.click(screen.getByRole('button'));
  const undo = screen.getByRole('button', { name: /^Undo/ });
  fireEvent.click(undo);
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(undo).toBeEnabled();
});

test('says when something newer stops an undo', async () => {
  const refused = new ApiError(409, JSON.stringify({ error: 'This was changed again since.' }));
  render(<AgentChanges changes={[off]} words={words} undo={() => () => Promise.reject(refused)} />);
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(screen.getByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This was changed again since.'));
});

test('shows nothing without changes, and names a setting from a newer server', () => {
  const { container, rerender } = render(
    <AgentChanges changes={[]} words={words} undo={() => null} />,
  );
  expect(container).toBeEmptyDOMElement();
  rerender(
    <AgentChanges
      changes={[change(1, [{ field: 'later', before: 1, after: 2 }])]}
      words={words}
      undo={() => null}
    />,
  );
  expect(screen.getByRole('button', { name: /changed later/ })).toBeInTheDocument();
  rerender(
    <AgentChanges
      changes={[change(1, [{ field: 'ignoreIntegrationWrites', before: false, after: true }])]}
      words={words}
      undo={() => null}
    />,
  );
  expect(screen.getByRole('button', { name: /changed ignore GitHub writes/ })).toBeInTheDocument();
});
