import { type ReactNode, useMemo } from 'react';
import { useProjectIconRows } from '@/lib/collections';
import { ProjectIconImagesContext } from './ProjectIcon';

/** Makes the synced uploaded icons available to every `ProjectIcon` beneath it. */
export function ProjectIconsProvider({ children }: { children: ReactNode }) {
  const rows = useProjectIconRows();
  const images = useMemo(
    () => new Map(rows.map((row) => [row.hash, `data:${row.contentType};base64,${row.data}`])),
    [rows],
  );
  return <ProjectIconImagesContext value={images}>{children}</ProjectIconImagesContext>;
}
