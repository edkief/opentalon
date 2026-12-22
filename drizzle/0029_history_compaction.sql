ALTER TABLE "conversations" ADD COLUMN "compacted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Until now only the newest 20 messages of a conversation were sent to the model.
-- From here on everything not compacted is, so mark what was already out of view:
-- otherwise every existing chat would load its whole past on its next turn (#110).
-- Embed chats keep their own limit.
UPDATE "conversations" SET "compacted" = true WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY "chat_id", "agent_id" ORDER BY "created_at" DESC, "id" DESC) AS "n"
    FROM "conversations"
    WHERE "active" AND "chat_id" NOT LIKE 'embed:%'
  ) AS "ranked" WHERE "n" > 20
);
