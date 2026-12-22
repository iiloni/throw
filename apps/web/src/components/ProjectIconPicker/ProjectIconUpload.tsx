import { isCustomProjectIcon } from '@throw/shared';
import { ImageUp, LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { Button } from '@/components/ui/button';
import { haptics } from '@/lib/haptics';
import { PROJECT_ICON_ACCEPT, ProjectIconError, prepareProjectIcon } from '@/lib/projectIconImage';
import { cn } from '@/lib/utils';

export interface ProjectIconUploadProps {
  /** Sends an image `prepareProjectIcon` made and resolves once this device has it. */
  onUpload: (image: Blob) => Promise<void>;
  /** Uploading needs the server; removing goes through the outbox like any other change. */
  offline: boolean;
}

/** The server's reason for a refused upload, or a general one. */
function uploadFailure(error: unknown) {
  if (error instanceof ProjectIconError) return error.message;
  if (error instanceof Error && 'status' in error && error.status === 400) {
    try {
      const { error: reason } = JSON.parse(error.message) as { error?: unknown };
      if (typeof reason === 'string') return `${reason}.`;
    } catch {
      // Not the server's JSON.
    }
  }
  return 'The image could not be uploaded. Try again.';
}

/**
 * Uploads an image, such as an app's own icon, as the project's icon (THR-189). The prepared
 * square shows at once while it uploads; then the synced icon takes its place.
 */
export function ProjectIconUpload({
  value,
  onUpload,
  onRemove,
  offline,
}: ProjectIconUploadProps & { value: string | null; onRemove: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const custom = isCustomProjectIcon(value);
  const busy = preview !== null;
  useEffect(() => (preview ? () => URL.revokeObjectURL(preview) : undefined), [preview]);

  async function upload(file: File) {
    setError(null);
    let url: string | null = null;
    try {
      const image = await prepareProjectIcon(file);
      url = URL.createObjectURL(image);
      setPreview(url);
      await onUpload(image);
      haptics.success();
    } catch (failure) {
      haptics.warning();
      setError(uploadFailure(failure));
    } finally {
      if (url) setPreview(null);
    }
  }

  return (
    <div className="mb-3 flex items-center gap-3" data-project-icon-upload>
      <div
        className={cn(
          'flex size-10 shrink-0 items-center justify-center rounded-xl',
          custom || busy ? 'bg-foreground/[0.04]' : 'bg-tint text-tint-accent',
          // An image, uploaded or on its way, fills the slot as an app icon with nothing behind it.
          'has-[>img]:bg-transparent',
        )}
      >
        {preview ? (
          <img
            src={preview}
            alt="New icon preview"
            className="size-10 rounded-[22%] object-cover opacity-70"
          />
        ) : custom ? (
          <ProjectIcon name={value} className="size-5" customClassName="size-10" />
        ) : (
          <ImageUp className="size-5" aria-hidden />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || offline}
            onClick={() => input.current?.click()}
          >
            {busy && <LoaderCircle className="animate-spin" aria-hidden />}
            {busy ? 'Uploading…' : custom ? 'Replace image' : 'Upload image'}
          </Button>
          {custom && !busy && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setError(null);
                onRemove();
              }}
            >
              Remove image
            </Button>
          )}
        </div>
        <p
          className={cn('mt-1 text-xs', error ? 'text-destructive' : 'text-muted-foreground')}
          role={error ? 'alert' : undefined}
        >
          {error ??
            (offline
              ? 'Uploading an image needs a connection.'
              : 'PNG, JPEG, WebP or SVG, such as an app’s icon. Square images fit best.')}
        </p>
      </div>
      <input
        ref={input}
        type="file"
        accept={PROJECT_ICON_ACCEPT}
        className="hidden"
        aria-label="Project icon image"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void upload(file);
        }}
      />
    </div>
  );
}
