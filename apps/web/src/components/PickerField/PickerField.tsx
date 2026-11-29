import { X } from 'lucide-react';
import { type ComponentProps, type RefObject, useEffect } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { cn } from '@/lib/utils';

/** The search field at the foot of a task's link pickers: a combobox for the list above it. */
export function PickerField({
  inputRef,
  value,
  onValueChange,
  listId,
  activeId,
  ...props
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onValueChange(value: string): void;
  listId: string;
  activeId: string | undefined;
} & Omit<ComponentProps<'input'>, 'ref' | 'value' | 'onChange' | 'className'>) {
  // With a keyboard at hand the search is ready to type into; a touch screen keeps its
  // keyboard down until the field is tapped, so the suggestions stay in view.
  useEffect(() => {
    if (window.matchMedia?.('(pointer: fine)').matches)
      inputRef.current?.focus({ preventScroll: true });
  }, [inputRef]);
  return (
    <div
      className={cn(
        'flex h-10 shrink-0 items-center gap-1 rounded-xl border border-border bg-background/40 pl-3 focus-within:ring-2 focus-within:ring-ring focus-within:ring-inset',
        value ? 'pr-1' : 'pr-3',
      )}
    >
      <input
        ref={inputRef}
        type="text"
        inputMode="search"
        role="combobox"
        aria-expanded
        aria-autocomplete="list"
        aria-controls={listId}
        aria-activedescendant={activeId}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="go"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        {...props}
      />
      {value && (
        <IconButton
          label="Clear search"
          tooltip={false}
          className="size-8 shrink-0 text-muted-foreground [&_svg]:size-4"
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            onValueChange('');
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <X />
        </IconButton>
      )}
    </div>
  );
}
