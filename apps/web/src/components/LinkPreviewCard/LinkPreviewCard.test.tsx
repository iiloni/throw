import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { LinkPreview } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedLink } from '@/lib/linkPreviews';
import { LinkPreviewCard, TaskLinkPreviews } from './LinkPreviewCard';

const fake = vi.hoisted(() => ({ refresh: vi.fn(), copy: vi.fn(), supported: true }));
vi.mock('@/lib/linkPreviews', async (original) => ({
  ...(await original<typeof import('@/lib/linkPreviews')>()),
  refreshLinkPreview: fake.refresh,
  copyLink: fake.copy,
}));
vi.mock('@/lib/compatibility', async (original) => ({
  ...(await original<typeof import('@/lib/compatibility')>()),
  useLinkPreviewsSupport: () => fake.supported,
}));
vi.mock('@/lib/collections', () => ({ useLinkPreviews: vi.fn(), useTaskComments: vi.fn() }));

function openMenu() {
  const trigger = screen.getByRole('button', { name: 'Link options' });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
}

afterEach(() => {
  cleanup();
  fake.supported = true;
  fake.copy.mockReset();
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
  it('shows the page’s title and site, tinted with its hue, and opens the link as written', () => {
    const { container } = render(<LinkPreviewCard link={link(preview())} workspaceId="w" />);
    const card = screen.getByRole('article', { name: 'A post' });
    expect(card.dataset.linkHue).toBe('250');
    expect(card.style.getPropertyValue('--link-hue')).toBe('250');
    // Catch's card leaves the page's description out.
    expect(within(card).queryByText('What the post says')).toBeNull();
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

  it('copies the link and refreshes its preview from its menu', () => {
    render(<LinkPreviewCard link={link(preview({ status: 'failed' }))} workspaceId="w" />);
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
    // The address as written, fragment and all.
    expect(fake.copy).toHaveBeenCalledWith('https://www.example.com/post#intro');
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Refresh preview' }));
    expect(fake.refresh).toHaveBeenCalledWith('w', 'https://www.example.com/post');
  });

  it('offers no refresh where the server cannot', () => {
    fake.supported = false;
    render(<LinkPreviewCard link={link(preview({ status: 'failed' }))} workspaceId="w" />);
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Refresh preview' })).toBeNull();
  });

  it('shows the address, neutral and with nothing to refresh, before the server has a preview', () => {
    render(<LinkPreviewCard link={link(undefined)} workspaceId="w" />);
    const card = screen.getByRole('article', { name: 'example.com/post' });
    expect(card.dataset.linkHue).toBeUndefined();
    expect(within(card).getByText('example.com')).toBeTruthy();
    openMenu();
    expect(
      screen.getByRole('menuitem', { name: 'Refresh preview' }).getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('waits while the server fetches', () => {
    render(
      <LinkPreviewCard
        link={link(preview({ status: 'pending', title: null, description: null, hue: null }))}
        workspaceId="w"
      />,
    );
    openMenu();
    expect(
      screen.getByRole('menuitem', { name: 'Refresh preview' }).getAttribute('aria-disabled'),
    ).toBe('true');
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
