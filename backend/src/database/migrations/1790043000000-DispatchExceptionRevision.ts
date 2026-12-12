import { MigrationInterface, QueryRunner } from 'typeorm';

export class DispatchExceptionRevision1790043000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "exceptions" ADD COLUMN IF NOT EXISTS "revision" integer NOT NULL DEFAULT 1');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "exceptions" DROP COLUMN IF EXISTS "revision"');
  }
}
