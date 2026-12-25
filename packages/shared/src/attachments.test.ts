import { describe, expect, it } from 'vitest';
import {
  attachmentKind,
  attachmentMimeTypeSchema,
  attachmentNameSchema,
  attachmentTypeAllowed,
  createAttachmentSchema,
  MAX_ATTACHMENT_SIZE,
} from './attachments';

const id = '0199a0a0-0000-7000-8000-00000000000a';

describe('attachment types', () => {
  it('shows only types that cannot hold a script', () => {
    expect(attachmentKind('image/png')).toBe('image');
    expect(attachmentKind('VIDEO/MP4')).toBe('video');
    expect(attachmentKind('audio/mpeg')).toBe('audio');
    for (const type of [
      'image/svg+xml',
      'text/html',
      'application/xhtml+xml',
      'text/xml',
      'application/pdf',
      'image/made-up',
    ])
      expect(attachmentKind(type), type).toBe('file');
  });

  it('matches a server’s patterns', () => {
    expect(attachmentTypeAllowed('application/zip', ['*/*'])).toBe(true);
    expect(attachmentTypeAllowed('image/png', ['image/*'])).toBe(true);
    expect(attachmentTypeAllowed('imagex/png', ['image/*'])).toBe(false);
    expect(attachmentTypeAllowed('application/pdf', ['image/*', 'application/pdf'])).toBe(true);
    expect(attachmentTypeAllowed('application/pdfx', ['application/pdf'])).toBe(false);
  });

  it('drops a type’s parameters and refuses what is not one', () => {
    expect(attachmentMimeTypeSchema.parse('Video/WebM; codecs=vp9')).toBe('video/webm');
    for (const type of ['', 'png', 'image/', 'text/html\r\nx: y', 'a/b/c'])
      expect(attachmentMimeTypeSchema.safeParse(type).success, type).toBe(false);
  });
});

describe('attachment requests', () => {
  it('makes a name safe to show and to put in a header', () => {
    expect(attachmentNameSchema.parse(' ../a\\b\r\n.png ')).toBe('.._a_b__.png');
    expect(attachmentNameSchema.parse('half \ud83d pair')).toBe('half _ pair');
    expect(attachmentNameSchema.parse('größe 😀.png')).toBe('größe 😀.png');
    expect(attachmentNameSchema.safeParse('   ').success).toBe(false);
    expect(attachmentNameSchema.safeParse('x'.repeat(256)).success).toBe(false);
  });

  it('writes ids in lower case, as files are named by them', () => {
    const parsed = createAttachmentSchema.parse({
      id: id.toUpperCase(),
      taskId: id,
      name: 'a.png',
      mimeType: 'image/png',
      size: 1,
    });
    expect(parsed).toMatchObject({ id, commentId: null });
  });

  it('refuses empty and impossible sizes, and fields the server sets', () => {
    const body = { id, taskId: id, name: 'a', mimeType: 'image/png', size: 1 };
    for (const change of [
      { size: 0 },
      { size: 1.5 },
      { size: MAX_ATTACHMENT_SIZE + 1 },
      { status: 'ready' },
      { workspaceId: id },
    ])
      expect(createAttachmentSchema.safeParse({ ...body, ...change }).success).toBe(false);
  });
});
