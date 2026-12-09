import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { LinkPreview } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedLink } from '@/lib/linkPreviews';
import { LinkPreviewCard, TaskLinkPreviews } from './LinkPreviewCard';

const fake = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/lib/linkPreviews', async (original) => ({
  ...(await original<typeof import('@/lib/linkPreviews')>()),
  refreshLinkPreview: fake.refresh,
}));
vi.mock('@/lib/collections', () => ({ useLinkPreviews: vi.fn(), useTaskComments: vi.fn() }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));

afterEach(() => {
  cleanup();
  fake.refresh.mockReset();
});

const preview = (values: Partial<LinkPreview> = {}): LinkPreview => ({
  workspaceId: 'w',
  url: 'https://www.example.com/post',
  status: 'ready',
  title: 'A post',
  description: 'What the post says',
  siteName: 'Example',
  imageHash: 'a'.repeat(64),
  imageWidth: 720,
  imageHeight: 377,
  iconHash: 'b'.repeat(64),
  hue: 250,
  fetchedAt: '2026-12-08T00:00:00Z',
  ...values,
});
const link = (value: LinkPreview | undefined): ResolvedLink => ({
  url: 'https://www.example.com/post',
  href: 'https://www.example.com/post#intro',
  preview: value,
});

describe('LinkPreviewCard', () => {
  it('shows the page, tinted with its site hue, and opens the link as written', () => {
    const { container } = render(<LinkPreviewCard link={link(preview())} workspaceId="w" />);
    const card = screen.getByRole('article', { name: 'A post' });
    expect(card.dataset.linkHue).toBe('250');
    expect(card.style.getPropertyValue('--link-hue')).toBe('250');
    expect(within(card).getByText('What the post says')).toBeTruthy();
    expect(within(card).getByText('Example')).toBeTruthy();
    const anchor = within(card).getByRole('link');
    expect(anchor.getAttribute('href')).toBe('https://www.example.com/post#intro');
    expect(anchor.getAttribute('rel')).toContain('noopener');
    const images = [...container.querySelectorAll('img')].map((img) => img.getAttribute('src'));
    expect(images).toEqual([
      expect.stringMatching(/\/api\/link-previews\/assets\/a{64}$/),
      expect.stringMatching(/\/api\/link-previews\/assets\/b{64}$/),
    ]);
  });

  it('refreshes its preview', () => {
    render(<LinkPreviewCard link={link(preview({ status: 'failed' }))} workspaceId="w" />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    expect(fake.refresh).toHaveBeenCalledWith('w', 'https://www.example.com/post');
  });

  it('shows the address, neutral and with nothing to refresh, before the server has a preview', () => {
    render(<LinkPreviewCard link={link(undefined)} workspaceId="w" />);
    const card = screen.getByRole('article', { name: 'example.com/post' });
    expect(card.dataset.linkHue).toBeUndefined();
    expect(within(card).getByText('example.com')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('waits while the server fetches', () => {
    render(
      <LinkPreviewCard
        link={link(preview({ status: 'pending', title: null, description: null, hue: null }))}
        workspaceId="w"
      />,
    );
    const button = screen.getByRole('button', { name: 'Fetching preview' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('TaskLinkPreviews', () => {
  it('lists the links under a heading, and nothing without any', () => {
    const { rerender } = render(<TaskLinkPreviews links={[link(preview())]} workspaceId="w" />);
    const section = screen.getByRole('region', { name: 'Web links' });
    expect(within(section).getAllByRole('article')).toHaveLength(1);
    rerender(<TaskLinkPreviews links={[]} workspaceId="w" />);
    expect(screen.queryByRole('region', { name: 'Web links' })).toBeNull();
  });
});
