import { fireEvent, render, screen } from '@testing-library/react';
import { MAX_INSTRUCTIONS_LENGTH } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { isUpdateReloadBlocked } from '@/lib/useUpdateReloadBlocked';

const server = vi.hoisted(() => ({ supported: true }));
vi.mock('@/lib/compatibility', () => ({ useInstructionsSupport: () => server.supported }));

import { WorkflowInstructions } from './WorkflowInstructions';

const onSave = vi.fn();
beforeEach(() => {
  server.supported = true;
  onSave.mockReset();
});

const show = (value: string | null | undefined = 'Ship daily.') =>
  render(
    <WorkflowInstructions
      value={value}
      placeholder="How you work"
      description="For agents."
      onSave={onSave}
    />,
  );
const field = () => screen.getByRole('textbox', { name: 'Instructions for AI agents' });
const type = (value: string) => fireEvent.change(field(), { target: { value } });

it('saves the text when the field is left, and holds an update’s reload until then', () => {
  show();
  expect(field()).toHaveValue('Ship daily.');
  expect(screen.getByText('11 / 8,000')).toBeInTheDocument();
  type('Ship weekly.');
  expect(screen.getByText('Saves when you leave the field.')).toBeInTheDocument();
  expect(isUpdateReloadBlocked()).toBe(true);
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.blur(field());
  expect(onSave).toHaveBeenCalledExactlyOnceWith('Ship weekly.');
  expect(isUpdateReloadBlocked()).toBe(false);
});

it('saves once when the page is left without a blur', () => {
  const { unmount } = show();
  type('');
  unmount();
  expect(onSave).toHaveBeenCalledExactlyOnceWith('');
});

it('does not save text that only differs in surrounding space', () => {
  show();
  type('  Ship daily.\n');
  fireEvent.blur(field());
  expect(onSave).not.toHaveBeenCalled();
  expect(field()).toHaveValue('Ship daily.');
});

it('returns to the saved text on Escape', () => {
  show();
  type('Something else');
  fireEvent.keyDown(field(), { key: 'Escape' });
  expect(field()).toHaveValue('Ship daily.');
  fireEvent.blur(field());
  expect(onSave).not.toHaveBeenCalled();
});

it('keeps text over the limit in the field, with how much to remove', () => {
  const { unmount } = show(null);
  const long = 'a'.repeat(MAX_INSTRUCTIONS_LENGTH + 1);
  type(`${long} `);
  expect(field()).toBeInvalid();
  expect(screen.getByRole('alert')).toHaveTextContent('Too long to save. Remove 1 character.');
  fireEvent.blur(field());
  expect(field()).toHaveValue(`${long} `);
  type(long.slice(1));
  expect(field()).toBeValid();
  type(long);
  unmount();
  expect(onSave).not.toHaveBeenCalled();
});

it('is not shown while the server has no instructions', () => {
  server.supported = false;
  show(undefined);
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});
