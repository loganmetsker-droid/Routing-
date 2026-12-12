import { MigrationInterface, QueryRunner } from 'typeorm';

export class PilotContractEvents1790039000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "pilot_contract_events" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
      "kind" varchar(16) NOT NULL CHECK ("kind" IN ('contract', 'terminated')),
      "effective_at" timestamptz NOT NULL,
      "document_reference" varchar(200) NOT NULL CHECK (length(trim("document_reference")) >= 3),
      "document_sha256" char(64) NOT NULL CHECK ("document_sha256" ~ '^[a-f0-9]{64}$'),
      "monthly_base_cents" integer NOT NULL DEFAULT 0 CHECK ("monthly_base_cents" >= 0),
      "recurring_discount_cents" integer NOT NULL DEFAULT 0 CHECK ("recurring_discount_cents" >= 0),
      "approved_by_user_id" uuid NOT NULL REFERENCES "app_users"("id") ON DELETE RESTRICT,
      "recorded_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "pilot_contract_amounts" CHECK (
        ("kind" = 'contract' AND "monthly_base_cents" > 0 AND "recurring_discount_cents" < "monthly_base_cents") OR
        ("kind" = 'terminated' AND "monthly_base_cents" = 0 AND "recurring_discount_cents" = 0)
      ),
      CONSTRAINT "pilot_contract_org_effective_unique" UNIQUE ("organization_id", "effective_at")
    )`);
    await runner.query('CREATE INDEX "pilot_contract_effective_idx" ON "pilot_contract_events" ("effective_at")');
    await runner.query(`CREATE FUNCTION reject_pilot_contract_event_change() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'Approved pilot contract events are immutable'; END;
      $$ LANGUAGE plpgsql`);
    await runner.query(`CREATE TRIGGER pilot_contract_events_immutable
      BEFORE UPDATE OR DELETE ON "pilot_contract_events"
      FOR EACH ROW EXECUTE FUNCTION reject_pilot_contract_event_change()`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "pilot_contract_events"');
    await runner.query('DROP FUNCTION reject_pilot_contract_event_change()');
  }
}
