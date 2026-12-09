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
-- Token writes so far name their agent, so a shared token's agents can tell them apart: a
-- comment's from the comment, which a merge kept current, and the rest from their token.
UPDATE "comment_activity" AS "a" SET "via_agent_id" = "c"."via_agent_id"
FROM "comments" AS "c"
WHERE "a"."via_token_id" IS NOT NULL AND "c"."id" = "a"."comment_id" AND "c"."via_token_id" = "a"."via_token_id";--> statement-breakpoint
UPDATE "comment_activity" AS "a" SET "via_agent_id" = "t"."agent_id"
FROM "mcp_tokens" AS "t"
WHERE "a"."via_agent_id" IS NULL AND "t"."id" = "a"."via_token_id";--> statement-breakpoint
UPDATE "structure_activity" AS "a" SET "via_agent_id" = "t"."agent_id"
FROM "mcp_tokens" AS "t"
WHERE "t"."id" = "a"."via_token_id";--> statement-breakpoint
-- A token's reactions so far are its agent's, as its writes are; each token had one agent, so
-- they stay apart under the reactor's uniqueness.
UPDATE "comment_reactions" AS "r" SET "via_agent_id" = "t"."agent_id"
FROM "mcp_tokens" AS "t"
WHERE "t"."id" = "r"."via_token_id";
