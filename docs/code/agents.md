# Agents and MCP: where the code is

A map of agents, their tokens and access, and MCP's workflow instructions. [The index](README.md)
says how paths are shortened.

Decision: ADR 0014. Fields: `docs/data-model.md`, "Agent".

## Agents

Agents are named apart from their tokens (THR-201, `docs/data-model.md` "Agent"): a token or OAuth
app picks its agent when it is made (`components/AgentPicker`, `chosenAgent` in the server's
`lib/agents.ts`), and renaming a token leaves its agent alone. Settings → Agents
(`/w/:workspaceId/agents`, `components/AgentSettings`, `routes/agents.ts`) edits each agent's
name, role, look and role instructions, pauses it (its tokens get a 403 from
`lib/mcpCredential.ts`), moves a connection and merges agents. Comments and history record
`viaAgentId`, which badges (`AgentAvatar`, `useAgent` in `lib/mentionables.ts`), reply quotes and
MCP's `agent` / `byYou` follow; `initialize` adds the agent's identity and role instructions after
the workspace's (`composeInstructions` in `mcp/instructions.ts`).

## Shared tokens

A token or app can also be shared by several agents (THR-237, ADR 0014): `mcp_tokens.agent_scope`
`selected` (`mcp_token_agents`) or `all`, with `agent_id` as an optional default. Its tools take
`asAgent`, resolved per call by `actAs` in `lib/mcpCredential.ts` (pause, tier and projects follow
the resolved agent), it lists `list_agents`, and `initialize` gives a roster
(`composeSharedInstructions`). Grants are checked and written by `checkGrant` / `writeGrant` in
`lib/agents.ts`, listed as `agentGrants` beside tokens and apps behind the `multiAgentTokens`
capability; `deleteAgent` deletes only tokens pinned to the agent.

In the app (THR-238), behind the same capability, creating a token and the OAuth consent page pick
One agent, Selected or All agents with an optional default (`AgentPicker/AgentScopePicker.tsx`,
whose `grantFieldsOf` builds the request), each token's and app's row in Settings → MCP shows an
`AgentGrantBadge` under it (`SettingsRow`'s `below`) that opens `ChangeAgents` to change them in
place (the token `PATCH`, or `PATCH /api/mcp-oauth/grants/:id`), and Settings → Agents lists
`sharedConnections` apart from pinned ones and says what deleting the agent leaves them. Reactions
sync `viaAgentId`, and `TaskDetails/CommentReactions.tsx` names and marks each reacting agent.

## Access

Each agent also has an access tier (`read_comment`, `contributor`, `full`) and a project scope
(all, or `agent_project_scopes`) (THR-215), set from its Access row in Settings → Agents behind
the `agentAccess` capability and carried on the MCP actor (`AgentGrant`). `mcp/grant.ts` maps
every tool to its tier (`TOOL_ACCESS`, checked in `server.ts`) and narrows reads and writes to its
projects (`inScope`, `reaches`), down to `list_changes`; `initialize` states the limits. A link to
an attachment outlives its call, so each use checks the agent again (`currentActor` in
`lib/mcpCredential.ts`).

## Workflow instructions

MCP sends the workspace's instructions in `initialize` (`mcp/instructions.ts`) and
`list_workspaces` and each project's in `list_projects`. Full agents can set project instructions
with `create_project` or `update_project` and edit their own role with `update_agent_instructions`
(`mcp/structure.ts`, ADR 0014, THR-281). Editing another agent's role on a shared token or calling
`update_workspace_instructions` requires access to every project. On shared tokens `asAgent` acts
and `agent` selects the target from the same roster. Only Settings changes access.

## Settings over MCP

`mcp/settings.ts` has `list_webhooks`, `update_webhook` and `update_agent` (THR-332, ADR 0014):
which webhooks an agent reaches (`follows`), what of a webhook it may read (`webhookViews`), and
the loop notice. `publicDeliveryError` in `webhooks/send.ts` keeps addresses out of errors.
`lib/agentChanges.ts` records each change and keeps the latest few, which `routes/webhooks.ts` and
`routes/agents.ts` return as `agentChanges`. `components/AgentChanges` shows them in Settings with
their old values and Undo, worded by `Webhooks/WebhookChanges.tsx` and `AgentSettings`.

## OAuth sign-in

MCP clients sign in through `/oauth/consent` (ADR 0014, `components/OauthConsent`), a route
outside the shell that picks the account and workspace and leaves for the client's callback
(`lib/oauthConsent.ts`). `/settings/mcp` lists Connected apps (`components/ConnectedApps`) beside
the static tokens.
