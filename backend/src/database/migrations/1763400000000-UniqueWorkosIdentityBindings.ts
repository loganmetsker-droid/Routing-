import { MigrationInterface, QueryRunner } from 'typeorm';

/** Deliberately fails on existing conflicts; never guesses which tenant/user wins. */
export class UniqueWorkosIdentityBindings1763400000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE UNIQUE INDEX "uq_app_users_workos_external_id" ON "app_users" ("external_id") WHERE "auth_provider" = 'workos' AND "external_id" IS NOT NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX "uq_organizations_workos_id" ON "organizations" ((settings->'identity'->>'workosOrganizationId')) WHERE NULLIF(settings->'identity'->>'workosOrganizationId', '') IS NOT NULL`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "uq_organizations_workos_id"`);
    await queryRunner.query(`DROP INDEX "uq_app_users_workos_external_id"`);
  }
}
