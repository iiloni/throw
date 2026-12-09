CREATE TABLE "mcp_token_agents" (
	"token_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	CONSTRAINT "mcp_token_agents_token_id_agent_id_pk" PRIMARY KEY("token_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "comment_reactions" DROP CONSTRAINT "comment_reactions_reactor_emoji";--> statement-breakpoint
ALTER TABLE "mcp_tokens" DROP CONSTRAINT "mcp_tokens_agent_id_agents_id_fk";
--> statement-breakpoint
ALTER TABLE "mcp_tokens" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "comment_activity" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "comment_reactions" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD COLUMN "agent_scope" text DEFAULT 'pinned' NOT NULL;--> statement-breakpoint
ALTER TABLE "structure_activity" ADD COLUMN "via_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_token_agents" ADD CONSTRAINT "mcp_token_agents_token_id_mcp_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."mcp_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_token_agents" ADD CONSTRAINT "mcp_token_agents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_token_agents_agent_id_index" ON "mcp_token_agents" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_reactions" ADD CONSTRAINT "comment_reactions_reactor_emoji" UNIQUE NULLS NOT DISTINCT("comment_id","user_id","via_token_id","via_agent_id","emoji");--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_agent_scope_check" CHECK ("mcp_tokens"."agent_scope" IN ('pinned', 'selected', 'all'));--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_pinned_agent_check" CHECK ("mcp_tokens"."agent_scope" <> 'pinned' OR "mcp_tokens"."agent_id" IS NOT NULL);--> statement-breakpoint
-- Token writes and reactions so far name the agent they were made as, so a shared token's
-- agents can tell them apart. A comment's history takes the comment's agent, which merges kept
-- current. Otherwise, as 0028 resolved comments and task history: the owner's agent named as
-- the token by then (a token renamed onto an agent's name had moved to it, so its earlier rows
-- stay with the agent they were made as), or else the agent its token acts as now.
UPDATE "comment_activity" AS "a" SET "via_agent_id" = "c"."via_agent_id"
FROM "comments" AS "c"
WHERE "a"."via_token_id" IS NOT NULL AND "c"."id" = "a"."comment_id" AND "c"."via_token_id" = "a"."via_token_id";--> statement-breakpoint
UPDATE "comment_activity" SET "via_agent_id" = coalesce(
  (SELECT "agents"."id" FROM "agents"
   WHERE "agents"."workspace_id" = "comment_activity"."workspace_id"
     AND "agents"."user_id" = "comment_activity"."user_id"
     AND "agents"."name" = "comment_activity"."via_token_name"
     AND "agents"."created_at" <= "comment_activity"."created_at"),
  (SELECT "mcp_tokens"."agent_id" FROM "mcp_tokens" WHERE "mcp_tokens"."id" = "comment_activity"."via_token_id")
)
WHERE "comment_activity"."via_token_id" IS NOT NULL AND "comment_activity"."via_agent_id" IS NULL;--> statement-breakpoint
UPDATE "structure_activity" SET "via_agent_id" = coalesce(
  (SELECT "agents"."id" FROM "agents"
   WHERE "agents"."workspace_id" = "structure_activity"."workspace_id"
     AND "agents"."user_id" = "structure_activity"."user_id"
     AND "agents"."name" = "structure_activity"."via_token_name"
     AND "agents"."created_at" <= "structure_activity"."created_at"),
  (SELECT "mcp_tokens"."agent_id" FROM "mcp_tokens" WHERE "mcp_tokens"."id" = "structure_activity"."via_token_id")
)
WHERE "structure_activity"."via_token_id" IS NOT NULL;--> statement-breakpoint
-- Each reaction already holds its emoji once per token, so naming its agent keeps it unique.
UPDATE "comment_reactions" SET "via_agent_id" = coalesce(
  (SELECT "agents"."id" FROM "agents"
   WHERE "agents"."workspace_id" = "comment_reactions"."workspace_id"
     AND "agents"."user_id" = "comment_reactions"."user_id"
     AND "agents"."name" = "comment_reactions"."via_token_name"
     AND "agents"."created_at" <= "comment_reactions"."created_at"),
  (SELECT "mcp_tokens"."agent_id" FROM "mcp_tokens" WHERE "mcp_tokens"."id" = "comment_reactions"."via_token_id")
)
WHERE "comment_reactions"."via_token_id" IS NOT NULL;
