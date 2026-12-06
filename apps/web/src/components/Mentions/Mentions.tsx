import type { Mentionable } from '@throw/shared';
import { createContext, type ReactNode, useContext } from 'react';
import { useMentionables } from '@/lib/mentionables';

/** Who text below can @mention; null where it offers no one. */
export const MentionsContext = createContext<readonly Mentionable[] | null>(null);

/** Text in `workspaceId` (a comment): `@` offers its members and agents to mention. */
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
