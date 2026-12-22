/** Device writes use membership alone. An MCP credential further narrows it to one workspace. */
export type WriteActor =
  | {
      userId: string;
      workspaceId?: never;
      viaTokenName?: never;
      tokenId?: never;
      viaAgentId?: never;
    }
  | {
      userId: string;
      workspaceId: string;
      viaTokenName: string;
      tokenId: string;
      /** The agent the token acts as (THR-201), which comments and history are attributed to. */
      viaAgentId: string;
    };
