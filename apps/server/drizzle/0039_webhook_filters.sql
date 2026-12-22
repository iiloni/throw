ALTER TABLE "webhook_deliveries" ADD COLUMN "change_types" text[];--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "task_status_ids" uuid[];--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "sources" text[];--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "addressed_agent_ids" uuid[];--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN "change_types" text[];--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN "status_ids" uuid[];--> statement-breakpoint
ALTER TABLE "webhooks" ADD COLUMN "ignore_integration_writes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_change_types_check" CHECK ("webhooks"."change_types" IS NULL OR (cardinality("webhooks"."change_types") > 0 AND "webhooks"."change_types" <@ ARRAY['created', 'moved', 'edited', 'github', 'deleted', 'comments', 'structure']::text[]));--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_status_ids_project" CHECK ("webhooks"."status_ids" IS NULL OR ("webhooks"."project_id" IS NOT NULL AND cardinality("webhooks"."status_ids") > 0));--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_filters_target" CHECK ("webhooks"."mention_agent_id" IS NULL OR "webhooks"."agent_trigger" = 'project_and_mentions' OR ("webhooks"."change_types" IS NULL AND "webhooks"."status_ids" IS NULL));