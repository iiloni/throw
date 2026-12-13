CREATE TABLE "notification_muted_projects" (
	"user_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_muted_projects_user_id_project_id_pk" PRIMARY KEY("user_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "notification_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"mentions_and_replies" boolean DEFAULT true NOT NULL,
	"comments" boolean DEFAULT true NOT NULL,
	"status_changes" boolean DEFAULT true NOT NULL,
	"new_tasks" boolean DEFAULT false NOT NULL,
	"push_mode" text DEFAULT 'off' NOT NULL,
	"mark_comments_read_on_notification_read" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_push_mode" CHECK ("notification_settings"."push_mode" IN ('off', 'mentions', 'all'))
);
--> statement-breakpoint
CREATE TABLE "task_notifications" (
	"user_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"last_event_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	"event_count" integer DEFAULT 1 NOT NULL,
	"kinds" jsonb NOT NULL,
	"has_mention" boolean DEFAULT false NOT NULL,
	"latest_kind" text NOT NULL,
	"latest_actor" jsonb NOT NULL,
	"latest_summary" jsonb NOT NULL,
	CONSTRAINT "task_notifications_user_id_task_id_pk" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
ALTER TABLE "notification_muted_projects" ADD CONSTRAINT "notification_muted_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_muted_projects" ADD CONSTRAINT "notification_muted_projects_membership_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_notifications" ADD CONSTRAINT "task_notifications_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_notifications" ADD CONSTRAINT "task_notifications_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_notifications" ADD CONSTRAINT "task_notifications_membership_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_muted_projects_project_id_index" ON "notification_muted_projects" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "notification_muted_projects_workspace_id_user_id_index" ON "notification_muted_projects" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "task_notifications_workspace_id_user_id_last_event_at_index" ON "task_notifications" USING btree ("workspace_id","user_id","last_event_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "task_notifications_task_id_index" ON "task_notifications" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_notifications_project_id_index" ON "task_notifications" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "task_notifications_read_at_index" ON "task_notifications" USING btree ("read_at") WHERE "task_notifications"."read_at" IS NOT NULL AND "task_notifications"."last_event_at" <= "task_notifications"."read_at";