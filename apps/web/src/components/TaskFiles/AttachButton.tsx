import { FileText, Images, Paperclip, Plus } from 'lucide-react';
import { IconButton } from '@/components/IconButton/IconButton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useMedia } from '@/lib/media';
import { type PickerKind, pickFiles } from '@/lib/pickFiles';
import { cn } from '@/lib/utils';

/**
 * Whether photos and files have pickers of their own to choose between, as on phones and tablets.
 * A computer has one window for both.
 */
export const useSeparatePickers = () => useMedia('(pointer: coarse)');

export const PICKERS = [
  { kind: 'media', label: 'Photos & videos', icon: Images },
  { kind: 'files', label: 'Files', icon: FileText },
] as const satisfies readonly { kind: PickerKind; label: string; icon: typeof Images }[];

/** A small button that picks files: at once with a mouse, or after asking which with a finger. */
export function AttachButton({
  label,
  icon,
  onPick,
  onNear,
  className,
}: {
  label: string;
  icon: 'plus' | 'paperclip';
  onPick: (files: File[]) => void;
  /** The user is about to pick. */
  onNear?: () => void;
  className?: string;
}) {
  const separate = useSeparatePickers();
  const pick = async (kind: PickerKind) => {
    onNear?.();
    const files = await pickFiles(kind);
    if (files.length) onPick(files);
  };
  const button = (
    <IconButton
      label={label}
      className={cn(
        'text-muted-foreground hover:text-foreground pointer-coarse:size-10 [&_svg]:size-4',
        className,
      )}
      onClick={separate ? undefined : () => void pick('files')}
    >
      {icon === 'plus' ? <Plus /> : <Paperclip />}
    </IconButton>
  );
  if (!separate) return button;
  return (
    <DropdownMenu modal={false} onOpenChange={(open) => open && onNear?.()}>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="z-[80] [&_[role=menuitem]]:min-h-11"
        data-no-swipe=""
      >
        {PICKERS.map(({ kind, label: name, icon: Icon }) => (
          <DropdownMenuItem key={kind} onSelect={() => void pick(kind)}>
            <Icon /> {name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The dock's panel on a touch screen, as Catch's attachment picker: which picker to open. */
export function AttachPanel({ onPick }: { onPick: (files: File[]) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2 px-3 pt-3 pb-1">
      {PICKERS.map(({ kind, label, icon: Icon }) => (
        <button
          key={kind}
          type="button"
          onClick={async () => {
            const files = await pickFiles(kind);
            if (files.length) onPick(files);
          }}
          className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-2xl bg-foreground/5 px-2 py-3 text-foreground/80 text-sm outline-none hover:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon className="size-5" aria-hidden />
          {label}
        </button>
      ))}
    </div>
  );
}
