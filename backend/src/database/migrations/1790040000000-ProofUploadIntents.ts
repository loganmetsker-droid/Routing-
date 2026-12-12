import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProofUploadIntents1790040000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "proof_upload_intents" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
      "route_run_stop_id" uuid NOT NULL,
      "storage_uri" text NOT NULL UNIQUE,
      "storage_key" text NOT NULL UNIQUE,
      "storage_provider" varchar(16) NOT NULL CHECK ("storage_provider" IN ('local', 'r2')),
      "storage_bucket" varchar(255),
      "status" varchar(16) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'completed', 'cleaned')),
      "proof_id" uuid REFERENCES "proof_artifacts"("id") ON DELETE RESTRICT,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "settled_at" timestamptz,
      CONSTRAINT "proof_upload_intent_settlement" CHECK (
        ("status" = 'pending' AND "proof_id" IS NULL AND "settled_at" IS NULL) OR
        ("status" = 'completed' AND "proof_id" IS NOT NULL AND "settled_at" IS NOT NULL) OR
        ("status" = 'cleaned' AND "proof_id" IS NULL AND "settled_at" IS NOT NULL)
      )
    )`);
    await runner.query('CREATE INDEX "proof_upload_intents_pending_created_idx" ON "proof_upload_intents" ("status", "created_at")');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "proof_upload_intents"');
  }
}
