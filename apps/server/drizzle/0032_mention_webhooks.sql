ALTER TABLE "webhooks" ADD COLUMN "mention_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_mention_agent_id_agents_id_fk" FOREIGN KEY ("mention_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhooks_mention_agent_id_index" ON "webhooks" USING btree ("mention_agent_id");