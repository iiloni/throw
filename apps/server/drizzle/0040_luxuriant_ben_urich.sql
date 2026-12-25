CREATE TABLE "agent_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"webhook_id" uuid,
	"agent_id" uuid,
	"via_agent_id" uuid NOT NULL,
	"via_agent_name" text NOT NULL,
	"via_token_name" text NOT NULL,
	"fields" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_changes_target" CHECK (num_nonnulls("agent_changes"."webhook_id", "agent_changes"."agent_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "agent_changes" ADD CONSTRAINT "agent_changes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_changes" ADD CONSTRAINT "agent_changes_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_changes" ADD CONSTRAINT "agent_changes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_changes_workspace_id_index" ON "agent_changes" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_changes_webhook_id_index" ON "agent_changes" USING btree ("webhook_id");--> statement-breakpoint
CREATE INDEX "agent_changes_agent_id_index" ON "agent_changes" USING btree ("agent_id");