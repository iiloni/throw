import { fireEvent, render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ProjectIcon, ProjectIconImagesContext } from './ProjectIcon';

const hash = 'a'.repeat(32);
const src = 'data:image/png;base64,iVBORw0KGgo=';

it('draws a bundled icon by name and the default for anything unknown', () => {
  const { container, rerender } = render(<ProjectIcon name="house" className="size-5" />);
  expect(container.querySelector('svg.lucide-house')).toHaveClass('size-5');
  rerender(<ProjectIcon name="not-an-icon" />);
  expect(container.querySelector('svg.lucide-folder')).toBeInTheDocument();
});

it('draws an uploaded image rounded at the size it is given', () => {
  const { container } = render(
    <ProjectIconImagesContext value={new Map([[hash, src]])}>
      <ProjectIcon name={`custom:${hash}`} className="size-5 text-tint-accent" />
    </ProjectIconImagesContext>,
  );
  const image = container.querySelector('img')!;
  expect(image).toHaveAttribute('src', src);
  expect(image).toHaveAttribute('alt', '');
  expect(image).toHaveClass('size-5', 'rounded-[22%]', 'object-cover');
  expect(container.querySelector('svg')).toBeNull();
});

it('sizes an uploaded image apart from a line icon where the place asks for it', () => {
  const icon = (name: string) => (
    <ProjectIcon name={name} className="size-5 text-tint-accent" customClassName="size-7" />
  );
  const { container, rerender } = render(
    <ProjectIconImagesContext value={new Map([[hash, src]])}>
      {icon(`custom:${hash}`)}
    </ProjectIconImagesContext>,
  );
  const image = container.querySelector('img')!;
  expect(image).toHaveClass('size-7', 'rounded-[22%]');
  expect(image).not.toHaveClass('size-5');

  // The bundled icon, and the default standing in for an image, keep the line icon's size.
  rerender(icon('house'));
  expect(container.querySelector('svg.lucide-house')).toHaveClass('size-5');
  expect(container.querySelector('svg.lucide-house')).not.toHaveClass('size-7');
  rerender(icon(`custom:${hash}`));
  expect(container.querySelector('svg.lucide-folder')).toHaveClass('size-5');
  expect(container.querySelector('svg.lucide-folder')).not.toHaveClass('size-7');

  rerender(
    <ProjectIconImagesContext value={new Map([[hash, src]])}>
      {icon(`custom:${hash}`)}
    </ProjectIconImagesContext>,
  );
  fireEvent.error(container.querySelector('img')!);
  expect(container.querySelector('svg.lucide-folder')).toHaveClass('size-5');
  expect(container.querySelector('svg.lucide-folder')).not.toHaveClass('size-7');
});

it('stands in the default icon until the image has synced, or when it cannot be drawn', () => {
  const { container, rerender } = render(
    <ProjectIcon name={`custom:${hash}`} className="size-4" />,
  );
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg.lucide-folder')).toHaveClass('size-4');

  rerender(
    <ProjectIconImagesContext value={new Map([[hash, src]])}>
      <ProjectIcon name={`custom:${hash}`} className="size-4" />
    </ProjectIconImagesContext>,
  );
  fireEvent.error(container.querySelector('img')!);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg.lucide-folder')).toHaveClass('size-4');
});

it('never draws a custom reference as an image for another hash', () => {
  const { container } = render(
    <ProjectIconImagesContext value={new Map([[hash, src]])}>
      <ProjectIcon name={`custom:${'b'.repeat(32)}`} />
      <ProjectIcon name="house" />
    </ProjectIconImagesContext>,
  );
  expect(container.querySelector('img')).toBeNull();
});
