import { type ComponentProps, lazy, memo, Suspense, useContext } from 'react';
import { TaskEditorReadyContext } from '@/components/Board/taskMotionContext';
import { MentionScope } from '@/components/Mentions/Mentions';
import { TaskReferenceScope } from '@/components/TaskReferences/TaskReferences';
import { DescriptionPreview } from './DescriptionPreview';

const Editor = memo(
  lazy(() =>
    import('./DescriptionEditor').then((module) => ({ default: module.DescriptionEditor })),
  ),
);

export function LazyDescriptionEditor({
  referencesFor,
  mentionsIn,
  ...props
}: ComponentProps<typeof Editor> & {
  /** The task this text belongs to: its `#KEY-N` references resolve in that task's workspace. */
  referencesFor?: string;
  /** A comment's workspace: its `@mentions` are drawn, and `@` offers who to name. */
  mentionsIn?: string;
}) {
  const ready = useContext(TaskEditorReadyContext);
  const preview = (
    <DescriptionPreview
      document={props.initialContent}
      editable={props.editable}
      placeholder={props.placeholder}
    />
  );
  const editor = !ready ? (
    preview
  ) : (
    <Suspense fallback={preview}>
      <Editor {...props} />
    </Suspense>
  );
  const scoped = mentionsIn ? (
    <MentionScope workspaceId={mentionsIn}>{editor}</MentionScope>
  ) : (
    editor
  );
  return referencesFor ? (
    <TaskReferenceScope taskId={referencesFor}>{scoped}</TaskReferenceScope>
  ) : (
    scoped
  );
}
