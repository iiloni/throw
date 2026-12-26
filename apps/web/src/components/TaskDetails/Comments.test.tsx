import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { type Comment, type CommentReaction, mentionLink, type mentionNames } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_PRESS_MS } from '@/components/ui/context-menu';
import { haptics } from '@/lib/haptics';
import { clearStagedFiles, readStagedFiles, stageChecked, stageFiles } from '@/lib/stagedFiles';
import { CommentComposer } from './CommentComposer';
import { CommentList, CommentPrompt } from './Comments';

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const fake = vi.hoisted(() => ({
  deleteComment: vi.fn(),
  editComment: vi.fn(),
  toggleReaction: vi.fn(() => true),
  desktop: true,
  mentionables: [] as Parameters<typeof mentionNames>[0],
  looks: '',
}));

vi.mock('@/lib/collections', () => ({ signedInUserId: 'me' }));
vi.mock('@/lib/attachments', () => ({
  addAttachment: vi.fn(),
  removeAttachmentWithUndo: vi.fn(),
  renameAttachment: vi.fn(),
  retryAttachment: vi.fn(),
  useAttachmentSource: () => ({ url: null, state: 'unavailable', retry: vi.fn() }),
}));
vi.mock('@/lib/comments', () => ({
  deleteComment: fake.deleteComment,
  editComment: fake.editComment,
  toggleReaction: fake.toggleReaction,
}));
vi.mock('@/lib/media', () => ({
  useDesktop: () => fake.desktop,
  useMedia: () => false,
}));
vi.mock('@/lib/mentionables', async () => {
  const { mentionNames } = await import('@throw/shared');
  const { useMemo } = await import('react');
  return {
    useMentionNames: () => useMemo(() => mentionNames(fake.mentionables), []),
    useAgentLooksKey: () => fake.looks,
    useMentionables: () => fake.mentionables,
    useAgent: (_workspaceId: string, agentId: string | null | undefined) =>
      fake.mentionables.find((item) => item.kind === 'agent' && item.id === agentId) ?? null,
  };
});
vi.mock('@/lib/haptics', () => ({
  haptics: {
    warning: vi.fn(),
    success: vi.fn(),
    toggle: vi.fn(),
    selection: vi.fn(),
    longPress: vi.fn(),
  },
}));
vi.mock('@/lib/commentDrafts', () => ({
  readCommentDraft: () => null,
  storeCommentDraft: vi.fn(),
}));
vi.mock('@/components/DescriptionEditor/LazyDescriptionEditor', () => ({
  LazyDescriptionEditor: ({
    initialContent,
    editable,
  }: {
    initialContent: { content: { text?: string; content?: { text: string }[] }[] }[] | null;
    editable?: boolean;
  }) => {
    const text = (initialContent?.[0]?.content ?? [])
      .map((item) => item.text ?? item.content?.map((part) => part.text).join('') ?? '')
      .join('');
    return editable ? <div contentEditable data-testid="editor" /> : <p>{text}</p>;
  },
}));

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];
const comment = (fields: Partial<Comment> = {}): Comment => ({
  id: '018f0000-0000-7000-8000-000000000001',
  workspaceId: '018f0000-0000-7000-8000-000000000002',
  projectId: '018f0000-0000-7000-8000-000000000003',
  taskId: '018f0000-0000-7000-8000-000000000004',
  userId: 'me',
  viaTokenName: null,
  body: body('Ready for review'),
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  editedAt: null,
  ...fields,
});
const list = (comments: Comment[], pending = false) =>
  comments.map((item) => ({ type: 'comment' as const, id: item.id, comment: item, pending }));

beforeEach(() => {
  vi.clearAllMocks();
  fake.desktop = true;
  fake.looks = '';
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});

it('names the author and how long ago it synced', () => {
  render(
    <CommentList
      loading={false}
      comments={list([
        comment(),
        comment({ id: '018f0000-0000-7000-8000-000000000009', userId: 'someone' }),
      ])}
    />,
  );
  const own = screen.getByRole('article', { name: 'You commented' });
  expect(own).toHaveTextContent('You');
  expect(within(own).getByText(/5/, { selector: 'time' })).toBeInTheDocument();
  expect(within(own).getByRole('button', { name: 'Edit comment' })).toBeInTheDocument();
  // Only the author edits or deletes.
  const other = screen.getByRole('article', { name: 'Another member commented' });
  expect(within(other).queryAllByRole('button')).toHaveLength(0);
});

it('names an agent the device does not know yet by its token, without the reader', () => {
  render(
    <CommentList
      loading={false}
      comments={list([
        comment({ viaTokenName: 'Release agent' }),
        comment({
          id: '018f0000-0000-7000-8000-000000000009',
          userId: 'someone',
          viaTokenName: 'Their agent',
        }),
      ])}
    />,
  );
  const own = screen.getByRole('article', { name: 'Release agent commented' });
  expect(own).toHaveTextContent('via Release agent');
  expect(own).not.toHaveTextContent('You');
  // The token's name is the badge itself, so nothing repeats it.
  expect(within(own).queryByRole('button', { name: /Release agent/ })).toBeNull();
  // Someone else's agent still says whose it is.
  const other = screen.getByRole('article', { name: 'Their agent commented' });
  expect(other).toHaveTextContent('Another member');
});

it('names an agent’s comment by its agent, in its color, with the token as its hint', () => {
  const agentId = '018f0000-0000-7000-8000-0000000000aa';
  fake.mentionables = [
    { kind: 'agent', id: agentId, name: 'Reviewer', connected: true, color: 'violet', icon: null },
  ];
  render(
    <CommentList
      loading={false}
      comments={list([comment({ viaTokenName: 'T3 Code laptop', viaAgentId: agentId })])}
    />,
  );
  const own = screen.getByRole('article', { name: 'Reviewer commented' });
  expect(own).not.toHaveTextContent('You');
  expect(own).not.toHaveTextContent('T3 Code laptop');
  const pill = within(own).getByRole('button', { name: 'Reviewer' });
  expect(pill).toHaveAttribute('data-color', 'violet');
  expect(pill).toHaveAccessibleDescription('Via T3 Code laptop');
  // A tap, where there are no hints, spells the token out beside the badge.
  fireEvent.click(pill);
  expect(pill).toHaveAttribute('aria-expanded', 'true');
  expect(own).toHaveTextContent('Via T3 Code laptop');
  fake.mentionables = [];
});

it('marks a comment the server has not dated yet', () => {
  render(<CommentList loading={false} comments={list([comment({ createdAt: null })], true)} />);
  expect(screen.getByRole('article', { name: 'You commented' })).toHaveTextContent('Pending sync');
});

it('keeps its editor when the server’s copy only reorders the keys, and redraws a real change', () => {
  const thread = (item: Comment, pending = false) => (
    <CommentList loading={false} comments={list([item], pending)} />
  );
  const { rerender } = render(thread(comment({ createdAt: null }), true));
  const posted = screen.getByText('Ready for review');
  // As `jsonb` returns it.
  const synced = [{ content: [{ text: 'Ready for review', type: 'text' }], type: 'paragraph' }];
  rerender(thread(comment({ body: synced })));
  expect(screen.queryByText('Pending sync')).toBeNull();
  expect(screen.getByText('Ready for review')).toBe(posted);

  rerender(thread(comment({ body: body('Shipped') })));
  const edited = screen.getByText('Shipped');
  expect(edited).not.toBe(posted);

  // An agent's color, which a drawn mention reads once.
  fake.looks = 'agent:blue';
  rerender(thread(comment({ body: body('Shipped') })));
  expect(screen.getByText('Shipped')).not.toBe(edited);
});

it('asks before deleting, and keeps the comment when told to', () => {
  render(<CommentList loading={false} comments={list([comment()])} />);
  const own = screen.getByRole('article', { name: 'You commented' });
  fireEvent.click(within(own).getByRole('button', { name: 'Delete comment' }));
  // The toolbar's own delete gives way to the confirmation's.
  expect(within(own).getAllByRole('button', { name: 'Delete comment' })).toHaveLength(1);
  fireEvent.click(within(own).getByRole('button', { name: 'Keep comment' }));
  expect(fake.deleteComment).not.toHaveBeenCalled();
});

it('deletes once confirmed', () => {
  render(<CommentList loading={false} comments={list([comment()])} />);
  const own = screen.getByRole('article', { name: 'You commented' });
  fireEvent.click(within(own).getByRole('button', { name: 'Delete comment' }));
  fireEvent.click(within(own).getByRole('button', { name: 'Delete comment' }));
  expect(fake.deleteComment).toHaveBeenCalledWith(comment().id);
});

it('edits on the comment’s own card, and cancelling brings the text back', async () => {
  render(<CommentList loading={false} comments={list([comment()])} />);
  const own = screen.getByRole('article', { name: 'You commented' });
  fireEvent.click(within(own).getByRole('button', { name: 'Edit comment' }));
  expect(within(own).getByRole('region', { name: 'Comment editor' })).toBeInTheDocument();
  expect(within(own).queryByRole('button', { name: 'Edit comment' })).toBeNull();
  expect(within(own).getByRole('button', { name: 'Save' })).toHaveAttribute(
    'aria-keyshortcuts',
    'Control+Enter Meta+Enter',
  );
  await act(async () => {
    fireEvent.click(within(own).getByRole('button', { name: 'Cancel' }));
  });
  expect(within(own).queryByRole('region', { name: 'Comment editor' })).toBeNull();
  expect(own).toHaveTextContent('Ready for review');
});

it('offers to resume a draft, and opens the composer in its place', () => {
  const onCompose = vi.fn();
  const { rerender } = render(
    <CommentPrompt composing={false} hasDraft onCompose={onCompose} composer={<p>Composer</p>} />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Resume comment draft' }));
  expect(onCompose).toHaveBeenCalled();
  rerender(<CommentPrompt composing hasDraft onCompose={onCompose} composer={<p>Composer</p>} />);
  expect(screen.getByText('Composer')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Resume comment draft' })).toBeNull();
});

describe('writing beside the thread (THR-254)', () => {
  const target = comment({
    id: '018f0000-0000-7000-8000-000000000021',
    userId: 'someone',
    body: body('A long proposal'),
  });

  it('offers the toggle only where there is room, named for where the comment goes', () => {
    const toggle = vi.fn();
    const props = { draftFor: target.taskId, onSave: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<CommentComposer {...props} />);
    expect(
      screen.queryByRole('button', { name: /beside the comments|below the comments/ }),
    ).toBeNull();
    rerender(<CommentComposer {...props} beside={{ on: false, toggle }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Write beside the comments' }));
    expect(toggle).toHaveBeenCalledTimes(1);
    rerender(<CommentComposer {...props} fill beside={{ on: true, toggle }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Write below the comments' }));
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('region', { name: 'Comment editor' })).toHaveAttribute(
      'data-comment-composer',
      'beside',
    );
  });

  it('shows the comment answered from the banner, beside the thread', () => {
    const onShowReply = vi.fn();
    render(
      <CommentComposer
        draftFor={target.taskId}
        fill
        replyTo={target}
        onClearReply={vi.fn()}
        onShowReply={onShowReply}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Another member.*A long proposal\. Show that comment$/ }),
    );
    expect(onShowReply).toHaveBeenCalled();
  });

  it('leaves a note in the prompt that brings the comment beside back here', () => {
    const onWriteHere = vi.fn();
    const props = { hasDraft: true, onCompose: vi.fn(), composer: <p>Composer</p> };
    const { rerender } = render(
      <CommentPrompt {...props} composing beside onWriteHere={onWriteHere} />,
    );
    expect(screen.queryByText('Composer')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: /^Writing beside the comments.*Write it here instead$/ }),
    );
    expect(onWriteHere).toHaveBeenCalled();
    // Brought back below the thread, the composer takes its place again.
    rerender(<CommentPrompt {...props} composing onWriteHere={onWriteHere} />);
    expect(screen.getByText('Composer')).toBeInTheDocument();
    // Not writing at all, the prompt is the prompt, whichever way the device writes.
    rerender(<CommentPrompt {...props} composing={false} beside />);
    expect(screen.getByRole('button', { name: 'Resume comment draft' })).toBeInTheDocument();
  });

  it('marks the comment being answered in the thread', () => {
    const other = comment({ id: '018f0000-0000-7000-8000-000000000022' });
    const { container } = render(
      <CommentList comments={list([target, other])} loading={false} replyingTo={target.id} />,
    );
    expect(container.querySelector(`[id="history-${target.id}"]`)).toHaveAttribute(
      'data-reply-target',
    );
    expect(container.querySelector(`[id="history-${other.id}"]`)).not.toHaveAttribute(
      'data-reply-target',
    );
  });
});

describe('replies', () => {
  const question = comment({
    id: '018f0000-0000-7000-8000-000000000011',
    userId: 'someone',
    viaTokenName: 'Throw Orchestrator',
    body: body('Should the sync retry forever?'),
  });
  const answer = comment({
    id: '018f0000-0000-7000-8000-000000000012',
    replyToId: question.id,
    body: body('No, back off'),
  });

  it('shows mentions, in a comment and its quote, with the names people have now', () => {
    const asked = comment({
      id: '018f0000-0000-7000-8000-000000000013',
      userId: 'someone',
      body: [
        {
          type: 'paragraph',
          content: [
            mentionLink({ kind: 'agent', id: 'a1', name: 'Old bot' }),
            { type: 'text', text: ' and ', styles: {} },
            mentionLink({ kind: 'person', id: 'gone', name: 'Former member' }),
          ],
        },
      ],
    });
    fake.mentionables = [{ kind: 'agent', id: 'a1', name: 'Throw Orchestrator', connected: false }];
    render(
      <CommentList
        loading={false}
        comments={list([asked, comment({ id: answer.id, replyToId: asked.id })])}
      />,
    );
    fake.mentionables = [];
    const card = screen.getByRole('article', { name: 'Another member commented' });
    // Someone no longer in the workspace keeps the name they were mentioned by.
    expect(card).toHaveTextContent('@Throw Orchestrator and @Former member');
    const reply = screen.getByRole('article', { name: 'You commented' });
    expect(
      within(reply).getByRole('button', { name: /^Reply to Another member: @Throw Orchestrator/ }),
    ).toBeInTheDocument();
  });

  it('offers Reply on every comment where the server takes replies', () => {
    const onReply = vi.fn();
    render(<CommentList loading={false} comments={list([question])} onReply={onReply} />);
    const card = screen.getByRole('article', { name: 'Throw Orchestrator commented' });
    fireEvent.click(within(card).getByRole('button', { name: 'Reply' }));
    expect(onReply).toHaveBeenCalledWith(question.id);
  });

  it('leaves Reply out where the server takes none', () => {
    render(<CommentList loading={false} comments={list([question])} />);
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
  });

  it('quotes the comment replied to, and goes to it', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<CommentList loading={false} comments={list([question, answer])} />);
    const reply = screen.getByRole('article', { name: 'You commented' });
    const quote = within(reply).getByRole('button', {
      name: 'Reply to Throw Orchestrator: Should the sync retry forever?. Show that comment',
    });
    expect(quote).toHaveTextContent('Throw OrchestratorShould the sync retry forever?');
    fireEvent.click(quote);
    const target = document.getElementById(`history-${question.id}`)!;
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(document.activeElement).toBe(target);
  });

  it('says so quietly when the comment replied to is gone', () => {
    render(<CommentList loading={false} comments={list([answer])} />);
    expect(screen.getByText('Original comment deleted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show that comment/ })).toBeNull();
  });

  it('shows what a new comment replies to above it, until let go', () => {
    const onClearReply = vi.fn();
    render(
      <CommentComposer
        draftFor={answer.taskId}
        replyTo={question}
        onClearReply={onClearReply}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const editor = screen.getByRole('region', { name: 'Comment editor' });
    expect(editor).toHaveTextContent(
      'Replying to Throw Orchestrator · Should the sync retry forever?',
    );
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel reply' }));
    expect(onClearReply).toHaveBeenCalled();
  });
});

const reaction = (n: number, emoji: string, fields: Partial<CommentReaction> = {}) =>
  ({
    id: `018f0000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`,
    workspaceId: comment().workspaceId,
    projectId: comment().projectId,
    taskId: comment().taskId,
    commentId: comment().id,
    userId: 'me',
    viaTokenName: null,
    emoji,
    createdAt: `2026-12-01T10:00:${String(n).padStart(2, '0')}.000Z`,
    ...fields,
  }) satisfies CommentReaction;

describe('reactions', () => {
  it('leaves them out where the server keeps none', () => {
    render(<CommentList loading={false} comments={list([comment()])} />);
    expect(screen.queryByRole('button', { name: 'Add reaction' })).toBeNull();
  });

  it('groups them by emoji, marks the person’s own and names who reacted', () => {
    render(
      <CommentList
        loading={false}
        comments={list([comment()])}
        reactions={[
          reaction(1, '👀', { viaTokenName: 'Throw Orchestrator' }),
          reaction(2, '👀'),
          reaction(3, '👍', { userId: 'someone' }),
        ]}
      />,
    );
    const eyes = screen.getByRole('button', { name: 'Eyes, 2 reactions' });
    expect(eyes).toHaveAttribute('aria-pressed', 'true');
    expect(eyes).toHaveTextContent('👀2');
    const thumbs = screen.getByRole('button', { name: 'Thumbs up, 1 reaction' });
    expect(thumbs).toHaveAttribute('aria-pressed', 'false');
    fireEvent.focus(eyes);
    expect(
      screen.getAllByText('Reacted with 👀: via Throw Orchestrator, You').length,
    ).toBeGreaterThan(0);
    fireEvent.click(thumbs);
    expect(fake.toggleReaction).toHaveBeenCalledWith(comment().id, '👍');
  });

  it('names and marks the agent each reaction was made as, or its token before that', () => {
    const reviewer = '018f0000-0000-7000-8000-0000000000aa';
    const builder = '018f0000-0000-7000-8000-0000000000ab';
    fake.mentionables = [
      {
        kind: 'agent',
        id: reviewer,
        name: 'Reviewer',
        connected: true,
        color: 'violet',
        icon: null,
      },
      { kind: 'agent', id: builder, name: 'Builder', connected: true, color: null, icon: null },
    ];
    render(
      <CommentList
        loading={false}
        comments={list([comment()])}
        reactions={[
          // Two agents on one token react alike, and are two reactors.
          reaction(1, '👀', { viaTokenName: 'Harness', viaAgentId: reviewer }),
          reaction(2, '👀', { viaTokenName: 'Harness', viaAgentId: builder }),
          reaction(3, '👀', { userId: 'someone', viaTokenName: 'Theirs', viaAgentId: builder }),
          // One the device has not heard of, and one from an older server, name their token.
          reaction(4, '👍', {
            viaTokenName: 'Laptop',
            viaAgentId: '018f0000-0000-7000-8000-0000000000ac',
          }),
          reaction(5, '👍', { viaTokenName: 'Old token' }),
        ]}
      />,
    );
    const eyes = screen.getByRole('button', { name: 'Eyes, 3 reactions' });
    expect(eyes.querySelector('[data-color="violet"]')).not.toBeNull();
    fireEvent.focus(eyes);
    expect(
      screen.getAllByText('Reacted with 👀: Reviewer, Builder, Another member via Builder').length,
    ).toBeGreaterThan(0);
    const thumbs = screen.getByRole('button', { name: 'Thumbs up, 2 reactions' });
    expect(thumbs.querySelector('[data-color]')).toBeNull();
    fireEvent.focus(thumbs);
    expect(
      screen.getAllByText('Reacted with 👍: via Laptop, via Old token').length,
    ).toBeGreaterThan(0);
    fake.mentionables = [];
  });

  it('adds one from the quick set in a popover on desktop', async () => {
    render(<CommentList loading={false} comments={list([comment()])} reactions={[]} />);
    const own = screen.getByRole('article', { name: 'You commented' });
    await act(async () => {
      fireEvent.click(within(own).getByRole('button', { name: 'Add reaction' }));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Rocket' }));
    expect(fake.toggleReaction).toHaveBeenCalledWith(comment().id, '🚀');
    expect(screen.queryByRole('button', { name: 'Rocket' })).toBeNull();
  });

  it('opens the quick set and who reacted in place on a phone', () => {
    fake.desktop = false;
    render(
      <CommentList
        loading={false}
        comments={list([comment({ userId: 'someone' })])}
        reactions={[reaction(1, '✅', { viaTokenName: 'Release agent' })]}
      />,
    );
    const card = screen.getByRole('article', { name: 'Another member commented' });
    fireEvent.click(within(card).getByRole('button', { name: 'Add reaction' }));
    expect(within(card).getByRole('list', { name: 'Who reacted' })).toHaveTextContent(
      'via Release agent',
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Thinking' }));
    expect(fake.toggleReaction).toHaveBeenCalledWith(comment().id, '🤔');
    expect(within(card).queryByRole('list', { name: 'Who reacted' })).toBeNull();
  });

  it('waits for a pending comment to reach the server', () => {
    render(
      <CommentList
        loading={false}
        comments={list([comment({ createdAt: null })], true)}
        reactions={[]}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Add reaction' })).toBeNull();
  });
});

describe('the comment menu (THR-282)', () => {
  const other = comment({ id: '018f0000-0000-7000-8000-000000000009', userId: 'someone' });
  const menu = () => screen.getByRole('menu', { name: 'Comment actions' });
  const items = () =>
    within(menu())
      .getAllByRole('menuitem')
      .map((item) => item.textContent);

  it('offers the header’s actions from a right click anywhere on the comment', () => {
    const onReply = vi.fn();
    render(
      <CommentList loading={false} comments={list([comment()])} reactions={[]} onReply={onReply} />,
    );
    const own = screen.getByRole('article', { name: 'You commented' });
    fireEvent.contextMenu(within(own).getByText('Ready for review'));
    expect(items()).toEqual(['Reply', 'Add reaction', 'Edit comment', 'Delete comment']);
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Reply' }));
    expect(onReply).toHaveBeenCalledWith(comment().id);
  });

  it('edits and asks before deleting on the comment’s own card', () => {
    render(<CommentList loading={false} comments={list([comment()])} />);
    const own = screen.getByRole('article', { name: 'You commented' });
    fireEvent.contextMenu(own);
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Edit comment' }));
    expect(within(own).getByRole('region', { name: 'Comment editor' })).toBeInTheDocument();
    // While it is edited, the editor's own right click is the browser's.
    fireEvent.contextMenu(own);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('asks before deleting', () => {
    render(<CommentList loading={false} comments={list([comment()])} />);
    const own = screen.getByRole('article', { name: 'You commented' });
    fireEvent.contextMenu(own);
    fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Delete comment' }));
    expect(within(own).getByRole('button', { name: 'Keep comment' })).toBeInTheDocument();
    expect(fake.deleteComment).not.toHaveBeenCalled();
  });

  it('offers only what the reader can do on another member’s comment', () => {
    render(
      <CommentList loading={false} comments={list([other])} reactions={[]} onReply={vi.fn()} />,
    );
    fireEvent.contextMenu(screen.getByRole('article', { name: 'Another member commented' }));
    expect(items()).toEqual(['Reply', 'Add reaction']);
  });

  it('has none where there is nothing to do', () => {
    render(<CommentList loading={false} comments={list([other])} />);
    fireEvent.contextMenu(screen.getByRole('article', { name: 'Another member commented' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  describe('from a finger’s hold (THR-323)', () => {
    const touch = { pointerType: 'touch', pointerId: 1, button: 0, clientX: 40, clientY: 40 };
    const hold = (element: Element) => {
      fireEvent.pointerDown(element, touch);
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    };
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('opens, felt, with Copy text beside what the comment allows', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
      render(
        <CommentList loading={false} comments={list([other])} reactions={[]} onReply={vi.fn()} />,
      );
      hold(screen.getByText('Ready for review'));
      expect(items()).toEqual(['Reply', 'Add reaction', 'Copy text']);
      expect(haptics.longPress).toHaveBeenCalledTimes(1);
      await act(async () => {
        fireEvent.click(within(menu()).getByRole('menuitem', { name: 'Copy text' }));
      });
      expect(writeText).toHaveBeenCalledWith('Ready for review');
    });

    it('still offers the text of a comment with nothing else to do', () => {
      render(<CommentList loading={false} comments={list([other])} />);
      hold(screen.getByText('Ready for review'));
      expect(items()).toEqual(['Copy text']);
    });

    it('opens nothing on a comment with no text and nothing to do', () => {
      render(<CommentList loading={false} comments={list([{ ...other, body: body('') }])} />);
      hold(screen.getByRole('article', { name: 'Another member commented' }));
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('leaves a held button, and a comment being edited, alone', () => {
      render(<CommentList loading={false} comments={list([comment()])} onReply={vi.fn()} />);
      const own = screen.getByRole('article', { name: 'You commented' });
      const edit = within(own).getByRole('button', { name: 'Edit comment' });
      hold(edit);
      // Past Radix's own, longer hold too.
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.pointerUp(edit, touch);
      fireEvent.click(edit);
      hold(within(own).getByRole('region', { name: 'Comment editor' }));
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByRole('menu')).toBeNull();
      expect(own.className).not.toContain('select-none');
    });

    it('goes by the pointer in use where a device has both', () => {
      render(<CommentList loading={false} comments={list([comment()])} />);
      const own = screen.getByRole('article', { name: 'You commented' });
      hold(own);
      expect(items()).toEqual(['Copy text', 'Edit comment', 'Delete comment']);
      fireEvent.pointerUp(own, touch);
      fireEvent.keyDown(menu(), { key: 'Escape' });
      fireEvent.pointerDown(own, { ...touch, pointerType: 'mouse', button: 2 });
      fireEvent.contextMenu(own);
      expect(items()).toEqual(['Edit comment', 'Delete comment']);
    });
  });

  it('leaves a link’s right click to the browser', () => {
    const linked = comment({
      body: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Ready for review' }],
        },
      ],
    });
    render(<CommentList loading={false} comments={list([linked])} onReply={vi.fn()} />);
    const own = screen.getByRole('article', { name: 'You commented' });
    const link = document.createElement('a');
    link.href = 'https://example.com';
    link.textContent = 'example';
    within(own).getByText('Ready for review').append(link);
    fireEvent.contextMenu(link);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.contextMenu(own);
    expect(menu()).toBeInTheDocument();
  });
});

describe('files on a comment', () => {
  const attachTo = { draft: 'files-test', workspaceId: 'w' };
  const file = new File(['x'], 'sketch.png', { type: 'image/png' });
  afterEach(() => clearStagedFiles(attachTo.draft));

  it('can be sent without text, and can be left out again', () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
    );
    const onSave = vi.fn();
    render(<CommentComposer draftFor="t" attachTo={attachTo} onSave={onSave} onCancel={vi.fn()} />);
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    act(() => stageFiles(attachTo.draft, [file]));
    fireEvent.click(screen.getByRole('button', { name: 'Leave out sketch.png' }));
    expect(send).toBeDisabled();
    act(() => stageFiles(attachTo.draft, [file]));
    fireEvent.click(send);
    expect(onSave).toHaveBeenCalledWith([{ type: 'paragraph' }], [file]);
    expect(readStagedFiles(attachTo.draft)).toEqual([]);
  });

  it('waits for files that are still being checked, and drops them once it is closed', async () => {
    let answer = (_: File[]) => {};
    const check = () =>
      new Promise<File[]>((resolve) => {
        answer = resolve;
      });
    render(
      <CommentComposer
        initialContent={body('Text')}
        attachTo={attachTo}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const save = screen.getByRole('button', { name: 'Save' });
    let staging = Promise.resolve();
    act(() => {
      staging = stageChecked(attachTo.draft, check());
    });
    expect(save).toBeDisabled();
    await act(async () => {
      answer([file]);
      await staging;
    });
    expect(save).toBeEnabled();
    expect(readStagedFiles(attachTo.draft)).toHaveLength(1);
    act(() => {
      staging = stageChecked(attachTo.draft, check());
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    answer([file]);
    await staging;
    expect(readStagedFiles(attachTo.draft)).toEqual([]);
  });

  it('forgets an edit’s files with the edit, and keeps a new comment’s', () => {
    const props = { attachTo, onSave: vi.fn(), onCancel: vi.fn() };
    const written = render(<CommentComposer draftFor="t" {...props} />);
    act(() => stageFiles(attachTo.draft, [file]));
    written.unmount();
    expect(readStagedFiles(attachTo.draft)).toHaveLength(1);
    render(<CommentComposer initialContent={body('Old')} {...props} />).unmount();
    expect(readStagedFiles(attachTo.draft)).toEqual([]);
  });
});
