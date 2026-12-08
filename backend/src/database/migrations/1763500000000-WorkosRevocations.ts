import { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkosRevocations1763500000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "workos_revocations" (
      "kind" varchar(16) NOT NULL CHECK (kind IN ('session', 'user')),
      "subject_id" varchar(128) NOT NULL,
      "event_id" varchar(128) NOT NULL,
      "occurred_at" timestamptz NOT NULL,
      "received_at" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("kind", "subject_id")
    )`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "workos_revocations"');
  }
}
