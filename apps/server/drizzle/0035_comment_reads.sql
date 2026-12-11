CREATE TABLE "task_comment_reads" (
	"user_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_comment_reads_user_id_task_id_pk" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
ALTER TABLE "task_comment_reads" ADD CONSTRAINT "task_comment_reads_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_comment_reads" ADD CONSTRAINT "task_comment_reads_workspace_id_user_id_workspace_members_workspace_id_user_id_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."workspace_members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_comment_reads_task_id_index" ON "task_comment_reads" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_comment_reads_workspace_id_user_id_index" ON "task_comment_reads" USING btree ("workspace_id","user_id");