CREATE TABLE "agent_project_scopes" (
	"agent_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	CONSTRAINT "agent_project_scopes_agent_id_project_id_pk" PRIMARY KEY("agent_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "access" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "project_scope" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_project_scopes" ADD CONSTRAINT "agent_project_scopes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_project_scopes" ADD CONSTRAINT "agent_project_scopes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_project_scopes_project_id_index" ON "agent_project_scopes" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_access_check" CHECK ("agents"."access" IN ('read_comment', 'contributor', 'full'));--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_project_scope_check" CHECK ("agents"."project_scope" IN ('all', 'selected'));