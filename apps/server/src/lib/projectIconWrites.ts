import { createHash } from 'node:crypto';
import {
  customProjectIconRef,
  inspectProjectIcon,
  PROJECT_ICON_HASH_LENGTH,
  type ProjectIconIssue,
} from '@throw/shared';
import { sql } from 'drizzle-orm';
import type { Transaction } from '../db/client';
import { projectIcons } from '../db/schema';
import { findProject, lockProjectWorkspace, updateProject } from './projectWrites';
import type { WriteActor } from './writeActor';

/**
 * Stores `data` (base64) as the project's icon and names it in `projects.icon`, replacing the
 * image it had, in one transaction. Uploading the image the project already shows changes
 * nothing, so a retried request is safe.
 */
export async function setProjectIcon(
  tx: Transaction,
  actor: WriteActor,
  projectId: string,
  data: string,
): Promise<number | null | 'not-found' | { issue: ProjectIconIssue }> {
  const found = await findProject(tx, actor, projectId);
  if (!found || !(await lockProjectWorkspace(tx, actor, found.workspaceId))) return 'not-found';
  const project = await findProject(tx, actor, projectId);
  if (!project || project.deletedAt) return 'not-found';

  const bytes = Buffer.from(data, 'base64');
  const image = inspectProjectIcon(bytes);
  if ('issue' in image) return image;
  // Stored as the bytes say, so padding or stray characters in the request are dropped.
  const canonical = bytes.toString('base64');
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, PROJECT_ICON_HASH_LENGTH);
  const icon = customProjectIconRef(hash);
  if (project.icon === icon) return null;

  await tx
    .insert(projectIcons)
    .values({
      projectId,
      workspaceId: project.workspaceId,
      hash,
      contentType: image.contentType,
      data: canonical,
    })
    .onConflictDoUpdate({
      target: projectIcons.projectId,
      set: { hash, contentType: image.contentType, data: canonical, updatedAt: sql`now()` },
    });
  const result = await updateProject(tx, actor, projectId, { icon });
  if (result === 'not-found' || result === 'key-taken' || result === 'invalid-icon')
    throw new Error(`Could not name the stored icon: ${result}`);
  return result;
}
