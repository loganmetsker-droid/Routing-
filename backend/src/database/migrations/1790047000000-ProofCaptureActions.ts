import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProofCaptureActions1790047000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE proof_capture_actions (
      id uuid PRIMARY KEY,
      organization_id uuid NOT NULL,
      actor_id uuid NOT NULL,
      route_id uuid NOT NULL,
      route_run_stop_id uuid NOT NULL,
      kind varchar(32) NOT NULL,
      digest varchar(64) NOT NULL,
      intent_id uuid UNIQUE REFERENCES proof_upload_intents(id) ON DELETE RESTRICT,
      proof_id uuid UNIQUE REFERENCES proof_artifacts(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT proof_capture_action_kind CHECK (
        (kind = 'SIGNATURE' AND intent_id IS NULL AND proof_id IS NOT NULL)
        OR (kind IN ('BOL', 'DOCUMENT') AND intent_id IS NOT NULL)
      )
    )`);
  }

  async down(runner: QueryRunner): Promise<void> {
    // Never lose deduplication receipts. Keep the table when rolling back app code.
    await runner.query(`DO $$ BEGIN
      LOCK TABLE proof_capture_actions IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT FROM proof_capture_actions) THEN
        RAISE EXCEPTION 'Cannot discard proof replay history';
      END IF;
      DROP TABLE proof_capture_actions;
    END $$`);
  }
}
