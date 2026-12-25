import { access } from 'node:fs/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { MAX_ATTACHMENT_FRAMES, type McpInput, type McpOutput } from '@throw/shared';
import { ATTACHMENT_ACCESS_MS, attachmentLink } from '../attachments/access';
import { viewMedia } from '../attachments/media';
import { originalPath, partPath } from '../attachments/storage';
import type { McpActor } from '../lib/mcpCredential';
import { publicUrl } from './boundary';
import { relationTargetOf, requireAttachment, ToolError } from './read';

/** Why a picture or some frames are missing, so an agent knows to go by the file itself. */
function noticeFor(kind: string, shown: number | 'busy', wanted: number) {
  if (shown === 'busy')
    return 'Throw is busy with other files, so nothing is shown here. Download the original, or call again in a moment.';
  if (kind === 'image' && shown === 0)
    return 'Throw cannot show this image, as with HEIC or a damaged file. Download the original.';
  if (kind === 'video' && shown === 0)
    return 'Throw could not read any of the frames, as past the end or in a damaged file. Download the original.';
  if (kind === 'video' && shown < wanted)
    return `Only ${shown} of ${wanted} frames could be read, as others were past the end or took too long, or the video does not say how long it is. Ask for other moments with at, or download the original.`;
  return undefined;
}

/** A picture that stayed this long is said to have: nothing moved, or the recording had ended. */
const STILL_MS = 1000;
const seconds = (ms: number) => Math.round(ms) / 1000;
const caption = (atMs: number, sinceMs: number) =>
  atMs - sinceMs >= STILL_MS
    ? `At ${seconds(atMs)} s, unchanged since ${seconds(sinceMs)} s:`
    : `At ${seconds(atMs)} s:`;

/**
 * One attached file for an agent (ADR 0014): a link to the original, whatever it is, and what
 * there is to look at, for a client that cannot download it.
 */
export async function getAttachment(actor: McpActor, input: McpInput<'get_attachment'>) {
  const { taskId, attachment } = await requireAttachment(actor, input.attachment);
  const { id, kind } = attachment;
  if (input.at && kind !== 'video')
    throw new ToolError('This attachment is not a video, so leave out at.');
  if (attachment.status !== 'ready')
    throw new ToolError('This attachment is still being uploaded. Try again later.');
  const task = await relationTargetOf(actor, taskId);
  const here = await access(originalPath(id)).then(
    () => true,
    () => false,
  );
  if (!here)
    throw new ToolError(
      'Throw’s server does not have this file now, though it is still listed. Its operator needs to bring it back.',
    );

  const at = input.at?.map((moment) => Math.round(moment * 1000));
  const view = await viewMedia(originalPath(id), attachment, partPath(id), at);
  const pictures = view === 'busy' ? [] : view;
  // Made last, so the hour starts when the agent has the link.
  const now = Date.now();
  const agent = { tokenId: actor.tokenId, agentId: actor.viaAgentId };
  const result: McpOutput<'get_attachment'> = {
    task: { id: task.id, key: task.key, effectivelyTrashed: task.effectivelyTrashed },
    attachment,
    download: {
      url: `${publicUrl.origin}${attachmentLink(actor.userId, id, now, agent)}`,
      expiresAt: new Date(now + ATTACHMENT_ACCESS_MS).toISOString(),
    },
    shown: pictures.map(({ width, height, atMs, sinceMs }) => ({
      width,
      height,
      atSeconds: atMs === null ? null : seconds(atMs),
      sinceSeconds: sinceMs === null ? null : seconds(sinceMs),
    })),
    notice: noticeFor(
      kind,
      view === 'busy' ? view : pictures.length,
      at ? new Set(at).size : MAX_ATTACHMENT_FRAMES,
    ),
  };
  const content: CallToolResult['content'] = pictures.flatMap(({ data, atMs, sinceMs }) => [
    ...(atMs === null || sinceMs === null
      ? []
      : [{ type: 'text' as const, text: caption(atMs, sinceMs) }]),
    { type: 'image' as const, data: data.toString('base64'), mimeType: 'image/webp' },
  ]);
  return new WithContent(result, content);
}

/** A tool's result with more for the agent to look at than its data. */
export class WithContent<Result> {
  constructor(
    readonly result: Result,
    readonly content: CallToolResult['content'],
  ) {}
}
