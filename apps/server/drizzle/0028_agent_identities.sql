ALTER TABLE "agents" ADD COLUMN "subtitle" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "instructions" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD COLUMN "last_used_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_activity" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
-- What tokens still here wrote is attributed to the agent each acts as now.
UPDATE "comments" SET "via_agent_id" = "mcp_tokens"."agent_id"
FROM "mcp_tokens"
WHERE "mcp_tokens"."id" = "comments"."via_token_id";--> statement-breakpoint
UPDATE "task_activity" SET "via_agent_id" = "mcp_tokens"."agent_id"
FROM "mcp_tokens"
WHERE "mcp_tokens"."id" = "task_activity"."via_token_id";
