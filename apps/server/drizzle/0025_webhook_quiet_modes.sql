CREATE TABLE "webhook_quiet_modes" (
	"user_id" text NOT NULL,
	"workspace_id" uuid NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_quiet_modes_user_id_workspace_id_pk" PRIMARY KEY("user_id","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "webhook_quiet_modes" ADD CONSTRAINT "webhook_quiet_modes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_quiet_modes" ADD CONSTRAINT "webhook_quiet_modes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_quiet_modes_workspace_id_index" ON "webhook_quiet_modes" USING btree ("workspace_id");