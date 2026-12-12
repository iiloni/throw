ALTER TABLE "task_github_links" ADD COLUMN "rule_state" text;--> statement-breakpoint
-- Existing links were ruled on the state they show, so a late `opened` for one moves nothing.
UPDATE "task_github_links" SET "rule_state" = "state";
