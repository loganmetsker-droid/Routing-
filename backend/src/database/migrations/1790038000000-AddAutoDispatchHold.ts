import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAutoDispatchHold1790038000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "auto_dispatch_held_at" timestamptz');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE "jobs" DROP COLUMN IF EXISTS "auto_dispatch_held_at"');
  }
}
