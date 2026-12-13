import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WebhookQueued } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const server = vi.hoisted(() => ({
  queued: vi.fn<(workspaceId: string) => Promise<WebhookQueued>>(),
}));
const synced = vi.hoisted(() => ({
  projectId: '019a0000-0000-7000-8000-0000000000c1',
  backlog: '019a0000-0000-7000-8000-0000000000d1',
  doing: '019a0000-0000-7000-8000-0000000000d2',
}));
vi.mock('@/lib/collections', () => ({
  useProjects: () => ({
    projects: [{ id: synced.projectId, priorityNames: ['Now', '', '', '', ''] }],
    isLoading: false,
  }),
  useStatuses: () => ({
    statuses: [
      { id: synced.backlog, category: 'backlog', color: null },
      { id: synced.doing, category: 'active', color: null },
    ],
    isLoading: false,
  }),
  useTasks: () => ({
    tasks: [{ id: '019a0000-0000-7000-8000-0000000000a1', projectId: synced.projectId }],
    isLoading: false,
  }),
}));
vi.mock('@/lib/api', async (actual) => ({
  ...(await actual<typeof import('@/lib/api')>()),
  api: { webhookQueued: server.queued },
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { updateSyncStatus } from '@/lib/syncStatus';
import { type QuietModeQueue, resetWebhookQuietMode } from '@/lib/webhookQuietMode';
import { QuietModeCard, QuietModeHoverCard } from './QuietModeHoverCard';
import { listedSubjects, MAX_LISTED_SUBJECTS, queuedSummary } from './QuietModeQueue';

const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const taskId = '019a0000-0000-7000-8000-0000000000a1';
const webhookId = '019a0000-0000-7000-8000-0000000000b1';
type Mode = { quiet: boolean; since: string | null; usable: boolean };
const on: Mode = { quiet: true, since: '2026-12-04T10:00:00.000Z', usable: true };

const queued: WebhookQueued = {
  workspaceId,
  quiet: true,
  deliveries: 4,
  webhooks: [
    {
      id: webhookId,
      name: 'Coding agent',
      deliveries: 4,
      retrying: 1,
      moreSubjects: 2,
      subjects: [
        {
          kind: 'task',
          taskId,
          taskKey: 'THR-12',
          deliveries: 3,
          comments: 2,
          retrying: 0,
          changeTypes: ['created', 'moved', 'edited', 'comments'],
          created: { statusName: 'Backlog' },
          deleted: false,
          changes: [
            {
              field: 'statusId',
              previous: synced.backlog,
              requested: synced.doing,
              previousName: 'Backlog',
              requestedName: 'Doing',
              valued: true,
            },
            { field: 'priority', previous: 3, requested: 1, valued: true },
            { field: 'description', previous: null, requested: null, valued: false },
          ],
          moreChanges: 1,
        },
        {
          kind: 'task',
          taskId: '019a0000-0000-7000-8000-0000000000a2',
          taskKey: 'THR-9',
          deliveries: 1,
          comments: 0,
          retrying: 1,
          changeTypes: ['deleted'],
          created: null,
          deleted: true,
          changes: [],
          moreChanges: 0,
        },
        {
          kind: 'structure',
          projectId: '019a0000-0000-7000-8000-0000000000c1',
          projectKey: 'THR',
          projectName: 'Throw',
          deliveries: 1,
        },
      ],
    },
  ],
};
const idle: QuietModeQueue & { offline: boolean } = {
  queued: null,
  loading: false,
  failed: false,
  unsupported: false,
  offline: false,
};

beforeEach(() => {
  resetWebhookQuietMode();
  server.queued.mockReset().mockResolvedValue(queued);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  updateSyncStatus({ offline: false, signedOut: false });
});

function card(queue: Partial<typeof idle>, mode = on) {
  const anchor = document.createElement('button');
  document.body.append(anchor);
  render(<QuietModeCard anchor={anchor} mode={mode} queue={{ ...idle, ...queue }} />);
  return screen.getByRole('tooltip');
}

describe('queuedSummary', () => {
  const withRetries = (deliveries: number, retrying: number) => ({
    ...queued,
    deliveries,
    webhooks: [{ ...queued.webhooks[0]!, deliveries, retrying }],
  });
  it('says what turning it off sends and that retries keep their schedule, never how many', () => {
    expect(queuedSummary(withRetries(1, 0))).toBe('These send when you turn it off.');
    expect(queuedSummary(withRetries(5, 2))).toBe(
      'These send when you turn it off. Retries keep their own schedule.',
    );
    expect(queuedSummary(withRetries(1, 1))).toBe(
      'Only retries wait here, and they keep their own schedule.',
    );
  });
});

describe('listedSubjects', () => {
  it('lists every tile the server sent when nothing caps them', () => {
    const webhooks = Array.from({ length: 4 }, (_, index) => ({
      ...queued.webhooks[0]!,
      id: `019a0000-0000-7000-8000-00000000010${index}`,
    }));
    const all = listedSubjects({ ...queued, webhooks }, Number.POSITIVE_INFINITY);
    expect(all.moreWebhooks).toBe(0);
    expect(all.listed.flatMap(({ shown }) => shown)).toHaveLength(12);
    // Only what the server itself left out is counted.
    expect(all.listed.map(({ more }) => more)).toEqual([2, 2, 2, 2]);
  });
});

describe('QuietModeCard', () => {
  it('lists what each webhook will send, by task and project setup', () => {
    const tooltip = card({ queued });
    expect(tooltip).toHaveTextContent('Quiet mode on');
    // The retry keeps its schedule: ending quiet mode makes only the others due.
    expect(tooltip).toHaveTextContent(
      'These send when you turn it off. Retries keep their own schedule.',
    );
    // How many deliveries that takes is never told.
    expect(tooltip).not.toHaveTextContent(/deliver|waiting/);
    expect(screen.getByRole('region', { name: 'Coding agent' })).toBeInTheDocument();
    const tiles = screen.getAllByRole('listitem');
    expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual([
      'THR-12',
      'THR-9',
      'THR Throw',
    ]);
    // Each tile reads as its History tab would once it is sent: the key, then a line a change.
    const lines = (tile: HTMLElement) =>
      [...tile.querySelectorAll('p')].map((line) => line.textContent?.replace(/\s+/g, ' ').trim());
    expect(lines(tiles[0]!)).toEqual([
      'THR-12',
      'Created in Backlog',
      'Status Backlog to Doing',
      expect.stringMatching(/^Priority .+ to Now$/),
      '2 comments',
      // The description's line is past the tile's three, counted with the server's one more.
      'and 2 more changes',
    ]);
    expect(lines(tiles[1]!)).toEqual(['THR-9', 'Deleted', 'Retrying on its own schedule']);
    expect(lines(tiles[2]!)).toEqual(['THR', 'Throw setup changed']);
    expect(tiles[0]!.querySelector('[data-history-node]')).toHaveAttribute(
      'data-history-node',
      'created',
    );
    expect(screen.getByRole('region', { name: 'Coding agent' })).toHaveTextContent('and 2 more');
  });

  it('says when nothing is queued yet', () => {
    const tooltip = card({ queued: { ...queued, deliveries: 0, webhooks: [] } });
    expect(tooltip).toHaveTextContent('Nothing queued yet.');
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('fits a set number of tiles across webhooks and counts the rest', () => {
    const webhooks = Array.from({ length: 4 }, (_, index) => ({
      ...queued.webhooks[0]!,
      id: `019a0000-0000-7000-8000-00000000010${index}`,
      name: `Hook ${index}`,
    }));
    card({ queued: { ...queued, webhooks } });
    // Three tiles each: the first two webhooks fill the card.
    expect(screen.getAllByRole('listitem')).toHaveLength(MAX_LISTED_SUBJECTS);
    expect(screen.getAllByRole('region')).toHaveLength(2);
    expect(screen.getByRole('tooltip')).toHaveTextContent('and 2 more webhooks');
  });

  it('says offline what it last saw, or that it cannot look', () => {
    expect(card({ offline: true }, { ...on, usable: false })).toHaveTextContent(
      'Offline. Reconnect to see what is waiting and to turn it off.',
    );
    cleanup();
    const tooltip = card({ queued, offline: true }, { ...on, usable: false });
    expect(tooltip).toHaveTextContent('THR-12');
    expect(tooltip).toHaveTextContent('Offline: this is what was waiting when last checked.');
  });

  it('says it is checking before the first answer, and falls back to the hint on an older server', () => {
    expect(card({ loading: true })).toHaveTextContent('Checking what is waiting…');
    cleanup();
    expect(card({ unsupported: true })).toHaveTextContent(
      'Quiet mode on: webhooks are paused. Turn it off to send what changed.',
    );
  });
});

function toggle(mode = on) {
  return render(
    <TooltipProvider>
      <QuietModeHoverCard workspaceId={workspaceId} mode={mode}>
        <button type="button" aria-label="Quiet mode" aria-pressed={mode.quiet} />
      </QuietModeHoverCard>
    </TooltipProvider>,
  );
}

describe('QuietModeHoverCard', () => {
  it('opens on a resting mouse, reads what is queued and closes on a press', async () => {
    toggle();
    const button = screen.getByRole('button', { name: 'Quiet mode' });
    expect(button).toHaveAccessibleDescription(
      'Quiet mode on: webhooks are paused. Turn it off to send what changed.',
    );
    fireEvent.pointerEnter(button, { pointerType: 'mouse', buttons: 0 });
    const tooltip = await screen.findByRole('tooltip');
    expect(server.queued).toHaveBeenCalledWith(workspaceId, expect.any(AbortSignal));
    await waitFor(() => expect(tooltip).toHaveTextContent('Created in Backlog'));
    expect(button.getAttribute('aria-describedby')).toContain(tooltip.id);

    fireEvent.pointerDown(button, { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('reads again each time it opens, and closes on Escape', async () => {
    toggle();
    const button = screen.getByRole('button', { name: 'Quiet mode' });
    fireEvent.pointerEnter(button, { pointerType: 'mouse', buttons: 0 });
    await screen.findByRole('tooltip');
    // The card takes the key, so the board behind it does not close its task as well.
    expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerLeave(button, { pointerType: 'mouse' });
    fireEvent.pointerEnter(button, { pointerType: 'mouse', buttons: 0 });
    await screen.findByRole('tooltip');
    await waitFor(() => expect(server.queued).toHaveBeenCalledTimes(2));
  });

  it('never opens for touch, and not at all while quiet mode is off', async () => {
    const { unmount } = toggle();
    const button = screen.getByRole('button', { name: 'Quiet mode' });
    fireEvent.pointerEnter(button, { pointerType: 'touch', buttons: 0 });
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(screen.queryByRole('tooltip')).toBeNull();
    unmount();

    toggle({ quiet: false, since: null, usable: true });
    const off = screen.getByRole('button', { name: 'Quiet mode' });
    fireEvent.pointerEnter(off, { pointerType: 'mouse', buttons: 0 });
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(off).not.toHaveAttribute('aria-describedby');
    expect(server.queued).not.toHaveBeenCalled();
  });

  it('shows what it last saw offline without asking', async () => {
    toggle();
    const button = screen.getByRole('button', { name: 'Quiet mode' });
    fireEvent.pointerEnter(button, { pointerType: 'mouse', buttons: 0 });
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('Created in Backlog'),
    );
    fireEvent.pointerDown(button, { pointerType: 'mouse' });
    act(() => updateSyncStatus({ offline: true }));
    fireEvent.pointerEnter(button, { pointerType: 'mouse', buttons: 0 });
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Offline: this is what was waiting when last checked.');
    expect(server.queued).toHaveBeenCalledOnce();
  });
});
