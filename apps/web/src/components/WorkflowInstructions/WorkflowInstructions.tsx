import { MAX_INSTRUCTIONS_LENGTH, normalizeInstructions } from '@throw/shared';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { useInstructionsSupport } from '@/lib/compatibility';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { cn } from '@/lib/utils';

type Props = {
  /** The stored text; undefined from a server without instructions. */
  value: string | null | undefined;
  /** What to write, shown in the empty field. */
  placeholder: string;
  /** Who reads the text, and what it adds to. */
  description: ReactNode;
  onSave: (text: string) => void;
};

/**
 * The workflow instructions connected agents read (ADR 0014). Saved when the field or the page
 * is left, as a name is, and Escape returns to the saved text. Text over the limit stays in
 * the field until it fits. Not shown while the server has no instructions.
 */
export function WorkflowInstructions({ value, placeholder, description, onSave }: Props) {
  const supported = useInstructionsSupport();
  if (!supported) return null;
  return (
    <SettingsSection title="AI workflow instructions" description={description}>
      <InstructionsField
        value={value}
        placeholder={placeholder}
        label="Instructions for AI agents"
        onSave={onSave}
      />
    </SettingsSection>
  );
}

/**
 * The instructions field itself, for a section of its own: workflow instructions above, or an
 * agent's role instructions (THR-201) on its card in Settings → Agents.
 */
export function InstructionsField({
  value,
  placeholder,
  label,
  onSave,
}: {
  value: string | null | undefined;
  placeholder: string;
  label: string;
  /** Saves the text. One that answers whether it saved keeps the draft until it has. */
  onSave: (text: string) => void | Promise<boolean>;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value ?? '';
  // Counted as the server does, without surrounding space.
  const length = text.trim().length;
  const over = length - MAX_INSTRUCTIONS_LENGTH;
  const unsaved = draft !== null && normalizeInstructions(draft) !== (value ?? null);
  useEffect(() => (unsaved ? holdUpdateReload() : undefined), [unsaved]);

  const save = () => {
    if (draft === null || over > 0) return;
    const saved = unsaved ? onSave(draft) : undefined;
    if (!saved) return setDraft(null);
    const sent = draft;
    // Kept through a failed save, so nothing typed is lost; one typed since stays too.
    void saved.then((ok) => {
      if (ok) setDraft((current) => (current === sent ? null : current));
    });
  };
  // Leaving by a swipe or the system's Back does not blur the field first.
  const leave = useRef(save);
  leave.current = save;
  useEffect(() => () => leave.current(), []);

  return (
    <div className="flex flex-col gap-2 p-4">
      <label htmlFor={id} className="font-medium text-sm">
        {label}
      </label>
      <textarea
        id={id}
        value={text}
        placeholder={placeholder}
        aria-describedby={`${id}-hint`}
        aria-invalid={over > 0}
        // A drag here places the caret or selects, so it must not pull settings away.
        data-no-pull=""
        className="field-sizing-content max-h-[60dvh] min-h-40 w-full min-w-0 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-base leading-relaxed shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive md:text-sm"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && draft !== null) {
            event.preventDefault();
            setDraft(null);
          }
        }}
      />
      <div
        id={`${id}-hint`}
        className="flex items-start justify-between gap-3 text-muted-foreground text-xs"
      >
        {over > 0 ? (
          <span role="alert" className="text-destructive">
            Too long to save. Remove {over.toLocaleString()}{' '}
            {over === 1 ? 'character' : 'characters'}.
          </span>
        ) : (
          <span>{unsaved ? 'Saves when you leave the field.' : 'Markdown or plain text.'}</span>
        )}
        <span className={cn('shrink-0 tabular-nums', over > 0 && 'text-destructive')}>
          {length.toLocaleString()} / {MAX_INSTRUCTIONS_LENGTH.toLocaleString()}
        </span>
      </div>
    </div>
  );
}
