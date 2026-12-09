-- GitHub connections move from projects to workspaces (ADR 0017, THR-233): one connection per
-- workspace and repository, which projects follow through bindings, and status rules that
-- belong to the project. Live webhook URLs, secrets, tokens and delivery receipts carry over.
CREATE UNIQUE INDEX "projects_id_workspace_id_index" ON "projects" USING btree ("id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "github_connections_id_workspace_id_index" ON "github_connections" USING btree ("id","workspace_id");--> statement-breakpoint
CREATE TABLE "project_github_connections" (
	"project_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_github_connections_project_id_connection_id_pk" PRIMARY KEY("project_id","connection_id")
);
--> statement-breakpoint
CREATE TABLE "project_github_settings" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"pr_draft_opened_status_id" uuid,
	"pr_ready_for_review_status_id" uuid,
	"pr_merged_status_id" uuid,
	"pr_closed_status_id" uuid,
	"issue_closed_status_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_github_connections" ADD CONSTRAINT "project_github_connections_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_connections" ADD CONSTRAINT "project_github_connections_project_fk" FOREIGN KEY ("project_id","workspace_id") REFERENCES "public"."projects"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_connections" ADD CONSTRAINT "project_github_connections_connection_fk" FOREIGN KEY ("connection_id","workspace_id") REFERENCES "public"."github_connections"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_pr_draft_opened_status_id_statuses_id_fk" FOREIGN KEY ("pr_draft_opened_status_id") REFERENCES "public"."statuses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_pr_ready_for_review_status_id_statuses_id_fk" FOREIGN KEY ("pr_ready_for_review_status_id") REFERENCES "public"."statuses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_pr_merged_status_id_statuses_id_fk" FOREIGN KEY ("pr_merged_status_id") REFERENCES "public"."statuses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_pr_closed_status_id_statuses_id_fk" FOREIGN KEY ("pr_closed_status_id") REFERENCES "public"."statuses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_github_settings" ADD CONSTRAINT "project_github_settings_issue_closed_status_id_statuses_id_fk" FOREIGN KEY ("issue_closed_status_id") REFERENCES "public"."statuses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_github_connections_connection_id_index" ON "project_github_connections" USING btree ("connection_id");--> statement-breakpoint
-- Each project keeps the rules its connection held.
INSERT INTO "project_github_settings" ("project_id", "pr_draft_opened_status_id", "pr_ready_for_review_status_id", "pr_merged_status_id", "pr_closed_status_id", "issue_closed_status_id", "created_at", "updated_at")
SELECT "project_id", "pr_draft_opened_status_id", "pr_ready_for_review_status_id", "pr_merged_status_id", "pr_closed_status_id", "issue_closed_status_id", "created_at", "updated_at"
FROM "github_connections"
WHERE num_nonnulls("pr_draft_opened_status_id", "pr_ready_for_review_status_id", "pr_merged_status_id", "pr_closed_status_id", "issue_closed_status_id") > 0;--> statement-breakpoint
-- Projects of one workspace that connected the same repository share one connection: the one
-- that is on, then holds a token, then last heard from GitHub, then is newest.
CREATE TEMPORARY TABLE "github_connection_merge" AS
SELECT "id", "project_id", "workspace_id", "created_by", "created_at",
	first_value("id") OVER (
		PARTITION BY "workspace_id", lower("repository")
		ORDER BY "enabled" DESC, ("encrypted_token" IS NOT NULL) DESC, "last_delivery_at" DESC NULLS LAST, "created_at" DESC, "id" DESC
	) AS "canonical_id"
FROM "github_connections";--> statement-breakpoint
INSERT INTO "project_github_connections" ("project_id", "connection_id", "workspace_id", "created_by", "created_at")
SELECT "project_id", "canonical_id", "workspace_id", "created_by", "created_at" FROM "github_connection_merge";--> statement-breakpoint
-- A shared connection that holds no token takes one a merged connection held.
UPDATE "github_connections" AS "kept"
SET "auth_mode" = 'token', "encrypted_token" = "donor"."encrypted_token"
FROM (
	SELECT DISTINCT ON ("merge"."canonical_id") "merge"."canonical_id", "connection"."encrypted_token"
	FROM "github_connection_merge" AS "merge"
	JOIN "github_connections" AS "connection" ON "connection"."id" = "merge"."id"
	WHERE "connection"."encrypted_token" IS NOT NULL
	ORDER BY "merge"."canonical_id", "connection"."last_delivery_at" DESC NULLS LAST, "connection"."created_at" DESC, "connection"."id" DESC
) AS "donor"
WHERE "kept"."id" = "donor"."canonical_id" AND "kept"."encrypted_token" IS NULL;--> statement-breakpoint
-- Delivery receipts and their review and check signals move to the shared connection.
INSERT INTO "github_deliveries" ("connection_id", "delivery_id", "signal_key", "signal", "event", "received_at")
SELECT "merge"."canonical_id", "delivery"."delivery_id", "delivery"."signal_key", "delivery"."signal", "delivery"."event", "delivery"."received_at"
FROM "github_deliveries" AS "delivery"
JOIN "github_connection_merge" AS "merge" ON "merge"."id" = "delivery"."connection_id"
WHERE "merge"."id" <> "merge"."canonical_id"
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "github_connections" WHERE "id" IN (SELECT "id" FROM "github_connection_merge" WHERE "id" <> "canonical_id");--> statement-breakpoint
DROP TABLE "github_connection_merge";--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_projectId_unique";--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_pr_draft_opened_status_id_statuses_id_fk";
--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_pr_ready_for_review_status_id_statuses_id_fk";
--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_pr_merged_status_id_statuses_id_fk";
--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_pr_closed_status_id_statuses_id_fk";
--> statement-breakpoint
ALTER TABLE "github_connections" DROP CONSTRAINT "github_connections_issue_closed_status_id_statuses_id_fk";
--> statement-breakpoint
DROP INDEX "github_connections_workspace_id_index";--> statement-breakpoint
CREATE UNIQUE INDEX "github_connections_repository" ON "github_connections" USING btree ("workspace_id",lower("repository"));--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "pr_draft_opened_status_id";--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "pr_ready_for_review_status_id";--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "pr_merged_status_id";--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "pr_closed_status_id";--> statement-breakpoint
ALTER TABLE "github_connections" DROP COLUMN "issue_closed_status_id";
