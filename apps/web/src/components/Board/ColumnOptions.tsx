import { useState } from 'react';
import type { DrawerPage } from '@/components/Drawer/Drawer';
import { Row, Switch } from './BoardSettingsPanel';
import type { Project } from './model';
import { useCollapsedColumns } from './state';

/** A column a phone's flow track names, whose options the drawer shows. */
export type ColumnChoice = { id: string; name: string };

/**
 * A phone column's own options, a drawer page (ADR 0009) opened from its name on the flow
 * track: whether it folds while it holds no cards (THR-291).
 */
export function useColumnOptions(project: Project) {
  const [column, setColumn] = useState<ColumnChoice | null>(null);
  const page: DrawerPage | null = column && {
    key: `column:${column.id}`,
    title: column.name,
    fit: true,
    content: <ColumnOptions project={project} columnId={column.id} />,
  };
  return { open: setColumn, close: () => setColumn(null), page };
}

function ColumnOptions({ project, columnId }: { project: Project; columnId: string }) {
  const { foldsWhenEmpty, setFoldsWhenEmpty } = useCollapsedColumns(project);
  return (
    <div className="px-5 pb-[calc(var(--safe-bottom)+1.5rem)]">
      <Row
        label="Auto-collapse when empty"
        hint="Folds while it holds no tasks and opens when one arrives. Folding or opening it yourself lasts until then."
      >
        <Switch
          label="Auto-collapse when empty"
          checked={foldsWhenEmpty(columnId)}
          onChange={(value) => setFoldsWhenEmpty(columnId, value)}
        />
      </Row>
    </div>
  );
}
