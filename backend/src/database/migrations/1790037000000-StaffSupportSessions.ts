import { MigrationInterface, QueryRunner } from 'typeorm';

export class StaffSupportSessions1790037000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "staff_support_sessions" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "staff_user_id" uuid NOT NULL REFERENCES "app_users"("id") ON DELETE RESTRICT,
      "staff_auth_session_id" uuid NOT NULL REFERENCES "auth_sessions"("id") ON DELETE RESTRICT,
      "target_organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE RESTRICT,
      "reason" varchar(500) NOT NULL CHECK (char_length(btrim("reason")) BETWEEN 10 AND 500),
      "ticket_reference" varchar(128),
      "service_access_version" integer NOT NULL CHECK ("service_access_version" >= 0),
      "capability_hash" varchar(64) NOT NULL UNIQUE CHECK ("capability_hash" ~ '^[0-9a-f]{64}$'),
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "expires_at" timestamptz NOT NULL,
      "revoked_at" timestamptz,
      "revoked_by_user_id" uuid REFERENCES "app_users"("id") ON DELETE SET NULL,
      CONSTRAINT "staff_support_session_expiry" CHECK ("expires_at" > "created_at")
    )`);
    await runner.query(`CREATE INDEX "IDX_staff_support_auth_expiry" ON "staff_support_sessions" ("staff_auth_session_id", "expires_at")`);
    await runner.query(`CREATE INDEX "IDX_staff_support_org_created" ON "staff_support_sessions" ("target_organization_id", "created_at")`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "staff_support_sessions"');
  }
}
