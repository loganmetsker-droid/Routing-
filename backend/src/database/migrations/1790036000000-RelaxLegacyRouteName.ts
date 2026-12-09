import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The initial schema required a route name, but current route creation and the
 * Route entity identify routes by ID and do not write this legacy column.
 * Preserve existing names while allowing current routes to be inserted.
 */
export class RelaxLegacyRouteName1790036000000 implements MigrationInterface {
  name = 'RelaxLegacyRouteName1790036000000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE "routes" ALTER COLUMN "name" DROP NOT NULL');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`UPDATE "routes" SET "name" = 'Route ' || left("id"::text, 8) WHERE "name" IS NULL`);
    await runner.query('ALTER TABLE "routes" ALTER COLUMN "name" SET NOT NULL');
  }
}
