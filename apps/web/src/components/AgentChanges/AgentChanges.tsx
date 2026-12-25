import { type AgentChange, changeStands } from '@throw/shared';
import { ArrowRight, ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import { toast } from 'sonner';
import { AnimatedHeight } from '@/components/AnimatedHeight/AnimatedHeight';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { errorBody } from '@/lib/webhookSettings';

/** How a setting reads: its name in the form that edits it, and its values in words. */
export type SettingWords = Record<string, { label: string; say: (value: unknown) => string }>;

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * The edit that puts a change back, or null once any of its settings has changed again since:
 * undoing it then would undo someone else's later choice. It names the change, so the server
 * checks the same of what this page has not seen.
 */
export function undoFields(change: AgentChange, current: object): Record<string, unknown> | null {
  return changeStands(change.fields, current)
    ? {
        ...Object.fromEntries(change.fields.map(({ field, before }) => [field, before])),
        undoes: change.id,
      }
    : null;
}

/**
 * What agents changed about a webhook or an agent over MCP (THR-332): one line for the latest,
 * which opens the few the server keeps, each with its old values and, while it still stands, a
 * way to put them back.
 */
export function AgentChanges({
  changes,
  words,
  undo,
}: {
  changes: readonly AgentChange[];
  words: SettingWords;
  /** Puts a change back, or null when it cannot be. */
  undo: (change: AgentChange) => (() => Promise<unknown>) | null;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const listId = useId();
  const latest = changes[0];
  if (!latest) return null;
  const named = (change: AgentChange) =>
    change.fields
      .map(({ field }) => words[field]?.label ?? field)
      .map((label) => label.charAt(0).toLowerCase() + label.slice(1))
      .join(', ');

  async function putBack(act: () => Promise<unknown>) {
    setBusy(true);
    try {
      await act();
    } catch (error) {
      toast.error(
        (error instanceof ApiError && error.status === 409 && errorBody(error.message)) ||
          'Could not undo the change. Try again, or edit it here.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((was) => !was)}
        className="flex min-h-11 w-full items-center gap-2 rounded-lg text-left text-muted-foreground text-sm focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="min-w-0 flex-1 break-words">
          <span className="font-medium text-foreground">{latest.agent.name}</span> changed{' '}
          {named(latest)} · {when.format(new Date(latest.createdAt))}
        </span>
        <ChevronDown
          aria-hidden
          className={cn('size-4 shrink-0 transition-transform duration-200', open && 'rotate-180')}
        />
      </button>
      <div id={listId}>
        <AnimatedHeight anchor="top">
          {open && (
            <ol className="flex flex-col gap-3 pt-1 pb-2">
              {changes.map((change) => {
                const act = undo(change);
                return (
                  <li
                    key={change.id}
                    className="flex items-start gap-3 rounded-xl bg-foreground/[0.04] px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 text-sm">
                      <p className="break-words text-muted-foreground text-xs">
                        {change.agent.name} via {change.viaTokenName} ·{' '}
                        {when.format(new Date(change.createdAt))}
                      </p>
                      <dl className="flex flex-col gap-1 pt-1">
                        {change.fields.map(({ field, before, after }) => {
                          const word = words[field];
                          return (
                            <div key={field} className="break-words">
                              <dt className="inline font-medium">{word?.label ?? field}</dt>
                              {word && (
                                <dd className="inline">
                                  {': '}
                                  <span className="text-muted-foreground">{word.say(before)}</span>
                                  <ArrowRight
                                    role="img"
                                    aria-label="to"
                                    className="mx-1 inline size-3 align-baseline"
                                  />
                                  {word.say(after)}
                                </dd>
                              )}
                            </div>
                          );
                        })}
                      </dl>
                    </div>
                    {act && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-11 shrink-0"
                        disabled={busy}
                        aria-label={`Undo ${change.agent.name}’s change of ${named(change)}`}
                        onClick={() => void putBack(act)}
                      >
                        Undo
                      </Button>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </AnimatedHeight>
      </div>
    </div>
  );
}
