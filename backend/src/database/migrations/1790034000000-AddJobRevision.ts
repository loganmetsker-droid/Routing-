import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddJobRevision1790034000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "revision" integer NOT NULL DEFAULT 1',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "jobs" DROP COLUMN IF EXISTS "revision"');
  }
}
