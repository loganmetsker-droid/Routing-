import { MigrationInterface, QueryRunner } from 'typeorm';

export class OrganizationServiceAccess1790035000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE "organization_service_access" (
      "organization_id" uuid PRIMARY KEY REFERENCES "organizations"("id") ON DELETE CASCADE,
      "status" varchar(16) NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'suspended')),
      "version" integer NOT NULL DEFAULT 0 CHECK ("version" >= 0),
      "reason" varchar(500),
      "changed_by_user_id" uuid REFERENCES "app_users"("id") ON DELETE SET NULL,
      "changed_at" timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "organization_service_access"');
  }
}
