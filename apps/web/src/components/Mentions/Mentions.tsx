import type { Mentionable } from '@throw/shared';
import { createContext, type ReactNode, useContext } from 'react';
import { useMentionables } from '@/lib/mentionables';

/** The participants text below can @mention, longest name first; null where it mentions none. */
export const MentionsContext = createContext<Mentionable[] | null>(null);

/** Text in `workspaceId` (a comment): its @mentions are drawn, and `@` offers who to name. */
export function MentionScope({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const mentionables = useMentionables(workspaceId);
  return <MentionsContext.Provider value={mentionables}>{children}</MentionsContext.Provider>;
}

export const useMentions = () => useContext(MentionsContext);
