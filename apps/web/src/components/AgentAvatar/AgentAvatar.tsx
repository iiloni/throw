import type { Color } from '@throw/shared';
import { Bot } from 'lucide-react';
import { PROJECT_ICON_LABELS, ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { cn } from '@/lib/utils';

export type AgentLook = { color?: Color | null; icon?: string | null };

/** Whether `icon` names a bundled project icon an agent can wear. */
export const isAgentIcon = (icon: string | null | undefined): icon is string =>
  !!icon && Object.hasOwn(PROJECT_ICON_LABELS, icon);

/**
 * An agent's round mark (THR-201): its bundled icon on its color, or a robot on a quiet
 * ground for one that has neither, or that this device has not heard of yet.
 */
export function AgentAvatar({
  agent,
  className,
}: {
  agent: AgentLook | null | undefined;
  className?: string;
}) {
  const color = agent?.color ?? undefined;
  return (
    <span
      aria-hidden
      data-color={color}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full [&_svg]:size-3.5',
        color ? 'bg-tint text-tint-accent' : 'bg-foreground/[0.08] text-muted-foreground',
        className,
      )}
    >
      {isAgentIcon(agent?.icon) ? <ProjectIcon name={agent.icon} /> : <Bot />}
    </span>
  );
}
