ALTER TABLE "agents" ADD COLUMN "subtitle" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "instructions" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_activity" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
-- Until now an agent was named by its tokens (0027), so a row was written as the agent then
-- named as its token: the owner's agent of that name in the workspace, if it existed by then.
-- A token renamed onto another agent's name had moved to it, and its earlier rows stay with
-- the agent they were written as. Otherwise, as when the token's agent was renamed with it,
-- the row goes to the agent its token acts as now.
UPDATE "comments" SET "via_agent_id" = coalesce(
  (SELECT "agents"."id" FROM "agents"
   WHERE "agents"."workspace_id" = "comments"."workspace_id"
     AND "agents"."user_id" = "comments"."user_id"
     AND "agents"."name" = "comments"."via_token_name"
     AND "agents"."created_at" <= "comments"."created_at"),
  (SELECT "mcp_tokens"."agent_id" FROM "mcp_tokens" WHERE "mcp_tokens"."id" = "comments"."via_token_id")
)
WHERE "comments"."via_token_id" IS NOT NULL;--> statement-breakpoint
UPDATE "task_activity" SET "via_agent_id" = coalesce(
  (SELECT "agents"."id" FROM "agents"
   WHERE "agents"."workspace_id" = "task_activity"."workspace_id"
     AND "agents"."user_id" = "task_activity"."user_id"
     AND "agents"."name" = "task_activity"."via_token_name"
     AND "agents"."created_at" <= "task_activity"."created_at"),
  (SELECT "mcp_tokens"."agent_id" FROM "mcp_tokens" WHERE "mcp_tokens"."id" = "task_activity"."via_token_id")
)
WHERE "task_activity"."via_token_id" IS NOT NULL;
