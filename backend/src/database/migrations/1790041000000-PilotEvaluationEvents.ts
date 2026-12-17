import { MigrationInterface, QueryRunner } from 'typeorm';

export class PilotEvaluationEvents1790041000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "pilot_evaluation_events" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
      "kind" varchar(16) NOT NULL CHECK ("kind" IN ('approved', 'ended')),
      "effective_at" timestamptz NOT NULL,
      "scheduled_end_at" timestamptz,
      "approval_reference" varchar(200) NOT NULL CHECK (length(trim("approval_reference")) >= 3),
      "reason" varchar(500) NOT NULL CHECK (length(trim("reason")) >= 20),
      "approved_by_user_id" uuid NOT NULL REFERENCES "app_users"("id") ON DELETE RESTRICT,
      "recorded_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "pilot_evaluation_dates" CHECK (
        ("kind" = 'approved' AND "scheduled_end_at" > "effective_at") OR
        ("kind" = 'ended' AND "scheduled_end_at" IS NULL)
      ),
      CONSTRAINT "pilot_evaluation_org_effective_unique" UNIQUE ("organization_id", "effective_at")
    )`);
    await runner.query('CREATE INDEX "pilot_evaluation_effective_idx" ON "pilot_evaluation_events" ("effective_at")');
    await runner.query(`CREATE FUNCTION reject_pilot_evaluation_event_change() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'Approved pilot evaluation events are immutable'; END;
      $$ LANGUAGE plpgsql`);
    await runner.query(`CREATE TRIGGER pilot_evaluation_events_immutable
      BEFORE UPDATE OR DELETE ON "pilot_evaluation_events"
      FOR EACH ROW EXECUTE FUNCTION reject_pilot_evaluation_event_change()`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "pilot_evaluation_events"');
    await runner.query('DROP FUNCTION reject_pilot_evaluation_event_change()');
  }
}
