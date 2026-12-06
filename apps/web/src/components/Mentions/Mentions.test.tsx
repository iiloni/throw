import { render, screen } from '@testing-library/react';
import type { Mentionable } from '@throw/shared';
import { expect, it, vi } from 'vitest';
import { MentionScope, useMentions } from './Mentions';

const listed = vi.hoisted(() => new Map<string, Mentionable[]>());
vi.mock('@/lib/mentionables', () => ({
  useMentionables: (workspaceId: string) => listed.get(workspaceId) ?? [],
}));

function Names() {
  const mentions = useMentions();
  return <p>{mentions === null ? 'no one' : mentions.map(({ name }) => name).join(', ')}</p>;
}

it('offers the participants of the workspace a comment is in, and no one outside one', () => {
  listed.set('w1', [
    { kind: 'person', id: 'u1', name: 'Robin', connected: true },
    { kind: 'agent', id: 'a1', name: 'Reviewer', connected: true },
  ]);
  render(
    <>
      <MentionScope workspaceId="w1">
        <Names />
      </MentionScope>
      <Names />
    </>,
  );
  expect(screen.getByText('Robin, Reviewer')).toBeInTheDocument();
  expect(screen.getByText('no one')).toBeInTheDocument();
});
