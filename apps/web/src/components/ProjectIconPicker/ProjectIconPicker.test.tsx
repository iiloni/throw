import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ProjectIconImagesContext } from '@/components/ProjectIcon/ProjectIcon';
import { ProjectIconPicker } from './ProjectIconPicker';

it('marks the chosen icon, finds icons by name and offers the default only unfiltered', () => {
  const onChange = vi.fn();
  render(<ProjectIconPicker value="house" color="blue" onChange={onChange} />);
  expect(screen.getByRole('button', { name: 'Home icon' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Default icon' }));
  expect(onChange).toHaveBeenCalledWith(null);
  fireEvent.change(screen.getByLabelText('Find an icon'), { target: { value: 'hom' } });
  expect(screen.queryByRole('button', { name: 'Default icon' })).not.toBeInTheDocument();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Home icon' }));
  expect(onChange).toHaveBeenLastCalledWith('house');
});

const image = vi.hoisted(() => ({ prepareProjectIcon: vi.fn() }));
vi.mock('@/lib/projectIconImage', async (original) => ({
  ...(await original<typeof import('@/lib/projectIconImage')>()),
  prepareProjectIcon: image.prepareProjectIcon,
}));

const custom = `custom:${'c'.repeat(32)}`;
const file = new File(['png'], 'logo.png', { type: 'image/png' });

it('offers an upload only when given one', () => {
  render(<ProjectIconPicker value={null} color="blue" onChange={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Upload image' })).not.toBeInTheDocument();
});

it('uploads a picked image, previewing it until the synced icon arrives', async () => {
  const prepared = new Blob(['webp'], { type: 'image/webp' });
  image.prepareProjectIcon.mockResolvedValue(prepared);
  let finish!: () => void;
  const onUpload = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
  render(
    <ProjectIconPicker
      value="house"
      color="blue"
      onChange={vi.fn()}
      upload={{ offline: false, onUpload }}
    />,
  );
  fireEvent.change(screen.getByLabelText('Project icon image'), { target: { files: [file] } });
  expect(await screen.findByRole('img', { name: 'New icon preview' })).toHaveAttribute(
    'src',
    'blob:preview',
  );
  expect(screen.getByRole('button', { name: 'Uploading…' })).toBeDisabled();
  expect(image.prepareProjectIcon).toHaveBeenCalledWith(file);
  expect(onUpload).toHaveBeenCalledWith(prepared);
  await act(async () => finish());
  expect(screen.queryByRole('img', { name: 'New icon preview' })).not.toBeInTheDocument();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
});

it('replaces or removes an uploaded image, and says why an upload failed', async () => {
  const onChange = vi.fn();
  const onUpload = vi.fn();
  render(
    <ProjectIconPicker
      value={custom}
      color="blue"
      onChange={onChange}
      upload={{ offline: false, onUpload }}
    />,
  );
  expect(screen.getByRole('button', { name: 'Default icon' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  const { ProjectIconError } = await import('@/lib/projectIconImage');
  image.prepareProjectIcon.mockRejectedValue(new ProjectIconError('That image is over 10 MB.'));
  expect(screen.getByRole('button', { name: 'Replace image' })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Project icon image'), { target: { files: [file] } });
  expect(await screen.findByRole('alert')).toHaveTextContent('That image is over 10 MB.');
  expect(onUpload).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
  expect(onChange).toHaveBeenCalledWith(null);
});

it('keeps uploads for when there is a connection, and removing works offline', () => {
  const onChange = vi.fn();
  render(
    <ProjectIconPicker
      value={custom}
      color="blue"
      onChange={onChange}
      upload={{ offline: true, onUpload: vi.fn() }}
    />,
  );
  expect(screen.getByRole('button', { name: 'Replace image' })).toBeDisabled();
  expect(screen.getByText('Uploading an image needs a connection.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));
  expect(onChange).toHaveBeenCalledWith(null);
});

it('fills the upload slot with the image, and keeps the squircle for anything else', () => {
  const props = { color: 'blue' as const, onChange: vi.fn() };
  const upload = { offline: false, onUpload: vi.fn() };
  const slotClasses = ['size-10', 'bg-foreground/[0.04]', 'has-[>img]:bg-transparent'];
  const { container, rerender } = render(
    <ProjectIconImagesContext value={new Map([['c'.repeat(32), 'data:image/png;base64,AA==']])}>
      <ProjectIconPicker value={custom} upload={upload} {...props} />
    </ProjectIconImagesContext>,
  );
  const slot = () => container.querySelector('[data-project-icon-upload]')!.firstElementChild!;
  expect(slot().querySelector('img[data-project-icon="custom"]')).toHaveClass('size-10');
  expect(slot()).toHaveClass(...slotClasses);

  // Until the image syncs, the default icon stands in at a line icon's size on the squircle.
  rerender(<ProjectIconPicker value={custom} upload={upload} {...props} />);
  expect(slot().querySelector('img')).toBeNull();
  expect(slot().querySelector('svg.lucide-folder')).toHaveClass('size-5');
  expect(slot()).toHaveClass(...slotClasses);
});
