CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "reply_to_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
-- Each owner's tokens of one name in a workspace are one agent.
INSERT INTO "agents" ("id", "user_id", "workspace_id", "name", "created_at")
SELECT gen_random_uuid(), "user_id", "workspace_id", "name", min("created_at")
FROM "mcp_tokens"
GROUP BY "workspace_id", "user_id", "name";--> statement-breakpoint
UPDATE "mcp_tokens" SET "agent_id" = "agents"."id"
FROM "agents"
WHERE "agents"."workspace_id" = "mcp_tokens"."workspace_id"
  AND "agents"."user_id" = "mcp_tokens"."user_id"
  AND "agents"."name" = "mcp_tokens"."name";--> statement-breakpoint
ALTER TABLE "mcp_tokens" ALTER COLUMN "agent_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_workspace_id_user_id_name_index" ON "agents" USING btree ("workspace_id","user_id","name");--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_reply_to_id_comments_id_fk" FOREIGN KEY ("reply_to_id") REFERENCES "public"."comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_reply_to_id_index" ON "comments" USING btree ("reply_to_id");--> statement-breakpoint
CREATE INDEX "mcp_tokens_agent_id_index" ON "mcp_tokens" USING btree ("agent_id");